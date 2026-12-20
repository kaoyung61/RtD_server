// Сетевой вход на сервер. Устанавливаем, кто прислал сообщение, и передаём разрешённую команду в clientRequest.
// Подключаем постоянные соединения с клиентами из ws.
import { WebSocketServer, WebSocket } from "ws";
// Игровые правила выбирает обработчик команд. Здесь отвечаем за то, от какого соединения принять запрос.
import { clientRequest } from "./serverRequestFromClient.js";
// Сервер должен уметь и узнать отправителя по соединению, и найти соединение для личного ответа.
import {playersDB, roomsDB, mapsDB, playerSockets, socketPlayers, withRoomStateLock} from "./serverMemory.js";

// Эти действия меняют общую комнату. Проводим их по очереди, чтобы одновременные приказы не затёрли друг
// друга.
const roomMutationCommands = new Set([
    // Смена фазы, отмена, освобождение, перемещение и начало боя меняют одну общую карту.
    "requestNextPhase", "undoLastPhase", "choosePrisonRelease", "requestMove", "requestAttack", "battleRoll",
    // Ответы сторон о защите и отступлении нужно применять строго по очереди.
    "battleDefenderDecision", "requestBattleRetreat", "respondBattleRetreat", "respondBattleBackshot", "chooseBattleRetreat", "chooseBossRetreat",
    // Сюда же относятся наём, совместная атака, раздел очков, начало партии, расстановка и квесты.
    "requestHire", "requestDoubleAttack", "respondDoubleAttack", "chooseDoubleAttackGlory", "startNewGame", "setupPlacement", "claimQuest"
]);
// До входа разрешены только команды, необходимые для начала сеанса.
const unauthenticatedCommands = new Set([
    // До входа сетевой слой допускает проверку пароля и ключа, регистрацию и запросы карт. Затем обработчик может
    // отдельно проверить права.
    "loginOnServer", "authoriseOnServer", "newClientRegistration", "requestMapsList", "requestMapData"
]);
// Запоминаем, где игрок вошёл как основной пользователь. Дополнительный вход не должен отключить его основное
// устройство.
const playerSessionRoles = new Map();
// Соединение может ещё не успеть закрыться. После отзыва больше не принимаем от него приказы.
const revokedSockets = new WeakSet();

// При запуске подключает WebSocket к HTTP-серверу и назначает действия для новых соединений, сообщений и
// отключений. Значение не возвращает.
export function startWebSocket(server) {
    // Через это постоянное подключение игрок получит изменения карты без обновления страницы.
    const wss = new WebSocketServer({ server });

    // Когда подключается клиент, получаем его соединение в socket и назначаем реакции на сообщения, закрытие и
    // ошибки. Возвращать данные не нужно.
    wss.on("connection", socket => {
        // В журнале открытие канала видно отдельно от входа в аккаунт.
        console.log("[WEBSOCKET] New Socket connected");
        //sendToSocket(socket, { command: "requestToken" });

        // При каждом сообщении читаем присланный текст и передаём команду игре. Ответ отправим через соединение,
        // возвращаемое значение не требуется.
        socket.on("message", message => {
            // Различаем ошибку при разборе сообщения и сбой уже выбранного действия. Ответ об ошибке нужен отправителю.
            try {
                // Превращаем входной текст JSON в данные и запускаем обработку. Если она завершится ошибкой, функция в catch
                // запишет ошибку и ответит клиенту.
                void receiveMessage(socket, JSON.parse(message.toString())).catch(error => {
                    console.error("[REQUEST] ERROR:", error);
                    sendToSocket(socket, { command: "message", text: "Server could not process the request." });
                });
            // Непонятное сообщение не должно обрывать работу остальных подключений.
            } catch (error) {
                console.log("[IN  ] ERROR:", error);
                sendToSocket(socket, { type: "error", data: "Server error" });
            }
        });

        // После разрыва связи убираем старое соединение из списков сервера. Значение не возвращаем.
        socket.on("close", () => {
            // Освобождаем маршрут для личных сообщений, чтобы они не уходили на закрытое соединение.
            console.log("[WEBSOCKET] Socket closed");
            disconnectPlayer(socket);
        });
        // По журналу можно отличить сетевой сбой от отказа по правилам игры.
        socket.on("error", error => console.log("[WEBSOCKET] ERROR:", error));
    });
}

// После проверки входа связывает игрока с соединением. Возвращает false при отказе, иначе true. Дополнительный
// вход не вытесняет действующий основной.
export function registerPlayer(socket, playerId, sessionRole = "primary") {
    // Без номера владельца нельзя направлять личные задания и принимать игровые команды.
    if (!playerId) { console.log("[REG ] Player has no ID"); return false; }
    // Сравниваем новый вход с тем, откуда игрок уже подключён.
    const role = sessionRole === "secondary" ? "secondary" : "primary";

    // oldSocket — прежнее соединение этого игрока.
    const oldSocket = playerSockets.get(playerId);
    if (oldSocket && oldSocket !== socket) {
        // Активное основное подключение имеет приоритет перед дополнительной учётной записью на другом устройстве.
        const oldRole = playerSessionRoles.get(playerId) ?? "primary";
        const oldSocketActive = oldSocket.readyState === WebSocket.OPEN || oldSocket.readyState === WebSocket.CONNECTING;
        // Если основной вход ещё работает, дополнительному соединению запрещаем занять его место.
        if (role === "secondary" && oldRole === "primary" && oldSocketActive) {
            // Отказываем только новому соединению. Старое продолжит получать ход и личные сообщения.
            revokedSockets.add(socket);
            sendToSocket(socket, { command: "sessionConflict", playerID: Number(playerId), reason: "primary-session-active" });
            if (socket.readyState === WebSocket.OPEN) socket.close(4003, "Primary session is active");
            return false;
        }

        // При разрешённой замене заранее запрещаем старому соединению отдавать приказы.
        if (oldSocketActive) {
            revokedSockets.add(oldSocket);
            // Объясняем прежнему устройству, почему партия продолжится на другом экране.
            sendToSocket(oldSocket, {
                command: "sessionRevoked", playerID: Number(playerId),
                reason: role === "primary" ? "primary-session-started" : "session-replaced"
            });
        }
        // Убираем старую связь, чтобы прежнее соединение больше не могло выполнять команды игрока.
        socketPlayers.delete(oldSocket);
        // Закрываем прежний канал после отправки причины.
        if (oldSocketActive && oldSocket.readyState === WebSocket.OPEN) oldSocket.close(4001, "Session replaced");
    }

    // Если на одном соединении сменился владелец, прежний игрок больше не должен получать сюда личные сообщения.
    const oldPlayerId = socketPlayers.get(socket);
    if (oldPlayerId && oldPlayerId !== playerId && playerSockets.get(oldPlayerId) === socket) {
        playerSockets.delete(oldPlayerId);
        playerSessionRoles.delete(oldPlayerId);
    }

    // Прямой поиск по игроку нужен, чтобы доставить ему ответ.
    playerSockets.set(playerId, socket);
    // Обратный поиск нужен, чтобы понять, кто прислал команду.
    socketPlayers.set(socket, playerId);
    // Роль этого входа понадобится, когда тот же игрок подключится в следующий раз.
    playerSessionRoles.set(playerId, role);

    // По журналу проверяем, какой игрок теперь доступен для отправки обновлений.
    console.log(`[ REG ] Player '${playerId}' registered`);
    console.log("[ MEMORY ] Connected players:", [...playerSockets.keys()]);
    return true;
}

// При получении команды возвращает номер игрока по соединению или undefined, если вход ещё не выполнен.
export function getPlayerId(socket) {
    // Автор команды определяется зарегистрированным соединением. Номер из тела команды сам по себе прав не даёт.
    return socketPlayers.get(socket);
}

// Перед отправкой находит соединение адресата. Возвращает true, если сообщение удалось передать в сокет.
export function sendToPlayer(playerId, data) {
    //console.log("func sendToPlayer: Searching:", playerId);
    //console.log("func sendToPlayer: Registered:", [...playerSockets.keys()]);
    // К моменту рассылки игрок мог выйти. В таком случае личное сообщение некому доставить.
    const socket = playerSockets.get(playerId);
    if (!socket) { console.log(`[SEND] ERROR sendToPlayer: Player '${playerId}' not found`); return false; }

    //console.log(`func sendToPlayer: Player '${playerId}' found`);
    // Здесь уже известен получатель, остаётся передать сообщение по его каналу.
    return sendToSocket(socket, data);
}

// Когда соединение уже известно, переводит данные в текст JSON и отправляет их. Возвращает false при закрытом
// соединении или ошибке, иначе true.
export function sendToSocket(socket, data) {
    // Закрытое соединение больше не принимает данные, даже если на него ещё есть ссылка.
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;

    // Обе стороны ожидают текст JSON. Успех здесь означает передачу сообщения сокету, а не подтверждение игрока.
    try {
        socket.send(JSON.stringify(data));
        return true;
    // Соединение может оборваться уже во время отправки. Отмечаем неудачу для этого получателя.
    } catch (error) {
        console.log("[SEND] ERROR sendToSocket:", error);
        return false;
    }
}

// При закрытии соединения убирает его из списков, сохраняя возможное новое соединение того же игрока. Значение
// не возвращает.
function disconnectPlayer(socket) {
    // Убираем связь с закрытым каналом, даже если клиент так и не прошёл вход.
    const playerId = socketPlayers.get(socket);
    socketPlayers.delete(socket);

    // Позднее закрытие старого соединения не должно отключить новый вход того же игрока.
    if (!playerId) return;
    // Проверяем, что закрывается именно действующее соединение. Новое подключение того же игрока нужно оставить.
    if (playerSockets.get(playerId) === socket) {
        playerSockets.delete(playerId);
        playerSessionRoles.delete(playerId);
    }

    // Выход из сети фиксируем отдельно от выхода из комнаты.
    console.log(`[DISCONNECT] Player '${playerId}' disconnected`);
}

// При входящем сообщении проверяет право на команду и ставит изменения одной комнаты в очередь. После
// завершения не передаёт вызывающему коду отдельного результата.
async function receiveMessage(socket, data) {
    // При попытке действовать из недействующего сеанса сообщает о необходимости входа и закрывает открытое
    // соединение. Значение не возвращает.
    const rejectInactiveSocket = () => {
        // Предупреждаем устройство, что старым сеансом больше нельзя управлять фигурами.
        sendToSocket(socket, { command: "sessionRejected", text: "Сессия завершена. Войдите в аккаунт снова." });
        if (socket.readyState === WebSocket.OPEN) socket.close(4001, "Authentication required");
    };
    // Отклоняем отменённые сеансы и команды без входа, если их нет в списке разрешённых до авторизации.
    if (revokedSockets.has(socket) || (!socketPlayers.has(socket) && !unauthenticatedCommands.has(data?.command))) {
        // Останавливаем запрос до обращения к правилам игры.
        rejectInactiveSocket();
        return;
    }
    // Изменения одного стола ждут друг друга. Разные комнаты при этом могут продолжать игру независимо.
    const roomID = Number(data?.data?.roomID);
    if (roomMutationCommands.has(data?.command) && Number.isFinite(roomID)) {
        // После ожидания комнаты обработчик ещё раз проверяет сеанс и возвращает результат команды или прекращает работу
        // при отказе.
        await withRoomStateLock(roomID, () => {
            // Пока запрос ждал в очереди комнаты, сеанс мог завершиться. Проверяем его ещё раз.
            if (revokedSockets.has(socket) || !socketPlayers.has(socket)) {
                // Если за время ожидания игрок вошёл заново, прежний приказ уже не имеет силы.
                rejectInactiveSocket();
                return;
            }
            // Выполняем изменение пока за этой командой закреплена очередь комнаты.
            return clientRequest(socket, data);
        });
        // Повторно обрабатывать прошедшее через очередь сообщение нельзя.
        return;
    }
    // Остальные сообщения можно разобрать без ожидания изменений комнаты.
    await clientRequest(socket, data);
}
