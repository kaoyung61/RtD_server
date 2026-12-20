// Вход, регистрация, комнаты и рассылка их состояния. Ключ входа позволяет подтвердить аккаунт при повторном
// соединении.
// Подключаем вычисление отпечатков паролей и генерацию случайных значений из node:crypto.
import { randomBytes, scryptSync, timingSafeEqual, randomUUID } from "node:crypto";
// Вход связывает аккаунт с соединением. Для списка комнат и восстановления партии нужны сохранённые профили и
// текущее состояние в памяти.
import { sendToSocket, sendToPlayer } from "../serverNetwork.js";
import { deleteDatabaseObject, insertDatabaseObject, writeDatabaseObject, writeDatabaseValue } from "../serverDatabase.js";
import { registerPlayer, getPlayerId} from "../serverNetwork.js";
import { playersDB, roomsDB, mapsDB, playerSockets, activeBattles, publicBattleState } from "../serverMemory.js";
import { readMemoryValue } from "../serverMemory.js";
import { setupTargetsForRoom } from "./serverGameSetupUtils.js";
import { logRoom, roomActorName } from "../roomLogger.js";



// При входе по паролю проверяет учётную запись и отправляет ключ входа или ошибку. Для некорректного запроса
// возвращает false.
export async function client_loginOnServer(socket, data) {
    //console.log("CR_loginClient start");
    // Принимаем данные формы только в ожидаемом виде, чтобы некорректный запрос не попал в проверку пароля.
    if (!data || typeof data.login !== "string" || typeof data.password !== "string") {
        sendToSocket(socket, { command: "errLogin", type: "login" });
        return false;
    }
    // Пробелы по краям и регистр букв не должны мешать найти уже созданный логин.
    const normalizedLogin = data.login.trim().toLowerCase();
    let player = [...playersDB.values()].find(item => String(item.login ?? "").trim().toLowerCase() === normalizedLogin);
    //console.log("CR_loginClient: player:", player);
    // После проверки пароля устройство получает ключ для следующих входов. Регистрация соединения произойдёт при
    // подтверждении этого ключа.
    if (player && verifyPassword(data.password, player.password)) {
        sendToSocket(socket, { command: "token", token: player.token, playerID: Number(player.id) });
        //registerPlayer(socket, Number(player.id));
        //sendLobby(socket, player.token);
    // При неудаче форма входа остаётся открытой, доступа к комнатам нет.
    } else {
        sendToSocket(socket, { command: "errLogin", type: "login" });
    };
    //console.log("CR_loginClient end");

}

// При входе по ключу привязывает игрока к соединению и пересылает приглашения. Возвращает признак успешного
// входа.
export async function client_authoriseOnServer(socket, data) {
    //console.log("client_authoriseOnServer start");
    // По сохранённому ключу восстанавливаем владельца. Если запись не найдена, устройству нужен новый вход.
    const playerID = readMemoryValue(playersDB, "token", data.token, "id");

    if (!playerID) {
        sendToSocket(socket, { command: "errAuth", text: "Authorisation failed" });
        console.log("[AUTH] Authorisation failed");
        return false;
    }

    // Дополнительный аккаунт на общем устройстве не должен прервать основной вход того же игрока.
    const sessionRole = data?.sessionRole === "secondary" ? "secondary" : "primary";
    if (!registerPlayer(socket, Number(playerID), sessionRole)) return false;
    sendToSocket(socket, { command: "auth", success: true,playerID: playerID });
    sendPendingRoomInvitations(Number(playerID));
    //console.log("Authorisation successful");
    // Соединение уже связано с учётной записью и может получать личные сообщения.
    return true;
}


// При регистрации проверяет поля, сохраняет нового игрока и сообщает результат. Возвращает true при успехе и
// false при отказе.
export async function client_newRegistration(socket, data) {
    // Логин нужен для поиска, имя видят другие игроки. Пароль проверяется в том виде, в каком его ввёл
    // пользователь.
    const login = typeof data?.login === "string" ? data.login.trim().toLowerCase() : "";
    const name = typeof data?.name === "string" ? data.name.trim() : "";
    const password = typeof data?.password === "string" ? data.password : "";

    // Ограничиваем символы логина, чтобы по нему можно было однозначно находить и приглашать игрока.
    if (!/^[a-z0-9._-]{3,32}$/.test(login)) {
        sendToSocket(socket, { command: "errRegistration", text: "Логин: от 3 до 32 символов, латинские буквы, цифры, точка, дефис или подчёркивание." });
        return false;
    }
    // Для подписей в комнатах нужно непустое имя допустимой длины.
    if (!name || name.length > 40) {
        sendToSocket(socket, { command: "errRegistration", text: "Укажите имя длиной не более 40 символов." });
        return false;
    }
    // Слишком короткий или длинный пароль отклоняем до создания записи.
    if (password.length < 8 || password.length > 128) {
        sendToSocket(socket, { command: "errRegistration", text: "Пароль должен содержать от 8 до 128 символов." });
        return false;
    }
    // Одинаковый логин не должен обозначать двух разных игроков при входе или приглашении.
    if ([...playersDB.values()].some(player => String(player.login ?? "").trim().toLowerCase() === login)) {
        sendToSocket(socket, { command: "errRegistration", text: "Этот логин уже занят." });
        return false;
    }

    // Для повторного входа создаём отдельный ключ. У нового игрока пока нет комнат.
    const player = {
        login,
        name,
        password: hashPassword(password),
        token: randomUUID(),
        rooms: []
    };
    // Успех регистрации зависит от ответа базы, поскольку постоянный номер игрока появляется при записи.
    let inserted;
    try {
        inserted = await insertDatabaseObject("players", player);
    } catch (error) {
        // Keep registration failures visible in the server logs without exposing
        // database details to an unauthenticated client.
        console.error("[REGISTRATION] Account insert failed:", error?.message ?? error);
        sendToSocket(socket, { command: "errRegistration", text: "Не удалось создать аккаунт. Проверьте соединение и попробуйте ещё раз." });
        return false;
    }
    // Два устройства могли одновременно выбрать один логин. После первой проверки база ещё может сообщить о
    // дубликате.
    if (inserted?.databaseError === "duplicate") {
        sendToSocket(socket, { command: "errRegistration", text: "Этот логин уже занят." });
        return false;
    }
    // Без подтверждённой записи не добавляем в память пользователя, который исчезнет после перезапуска.
    if (!inserted) {
        sendToSocket(socket, { command: "errRegistration", text: "Не удалось создать аккаунт. Проверьте соединение и попробуйте ещё раз." });
        return false;
    }

    playersDB.set(inserted.id, inserted);
    sendToSocket(socket, { command: "registrationSuccess", text: "Аккаунт создан. Теперь войдите с новым логином и паролем." });
    // Новая учётная запись готова для входа.
    return true;
}

// Перед записью пароля создаёт случайную добавку и возвращает строку с названием алгоритма, добавкой и
// результатом вычисления.
// Случайная добавка хранится вместе с результатом вычисления. При проверке нужен тот же набор байтов.
function hashPassword(password) {
    // Случайная добавка позволяет хранить разные проверочные значения даже у пользователей с одинаковым паролем.
    const salt = randomBytes(16).toString("base64url");
    // hash — вычисленный отпечаток пароля для последующей проверки.
    const hash = scryptSync(password, salt, 64).toString("base64url");
    // Возвращаем одну строку с разделителем $. Позже по нему отделим название алгоритма, случайную добавку и
    // вычисленное значение.
    return `scrypt$${salt}$${hash}`;
}

// При входе или присоединении к комнате возвращает true, если пароль совпал с сохранённым. Учитывает старый
// формат записи.
function verifyPassword(password, storedPassword) {
    // При повреждённой записи нельзя подтвердить пароль. Для старого способа хранения предусмотрена отдельная
    // проверка.
    if (typeof storedPassword !== "string") return false;
    // Старые записи без метки scrypt сравниваем с введённым паролем напрямую.
    if (!storedPassword.startsWith("scrypt$")) return storedPassword === password;
    // Пропускаем название алгоритма. В salt берём добавку из сохранённой строки, в encodedHash — результат прежнего
    // вычисления.
    const [, salt, encodedHash] = storedPassword.split("$");
    // Для сравнения повторяем расчёт с той же случайной добавкой, которая использовалась при регистрации.
    if (!salt || !encodedHash) return false;
    try {
        // В expected восстанавливаем из текста исходные байты, с которыми будем сравнивать.
        const expected = Buffer.from(encodedHash, "base64url");
        // В actual заново вычисляем результат для введённого пароля с той же добавкой и длиной.
        const actual = scryptSync(password, salt, expected.length);
        // Пустой результат не принимаем. Для остальных сравниваем байты и возвращаем признак совпадения.
        return expected.length > 0 && timingSafeEqual(actual, expected);
    } catch {
        // Если сохранённое значение не удалось разобрать, вход не подтверждаем.
        return false;
    }
}

// При открытии комнаты проверяет членство и отправляет данные подключения. После завершения не передаёт
// вызывающему коду отдельного результата.
export async function client_connectRoom(socket, request) {
    //console.log("client_connectRoom start");
    // Узнаём список комнат по учётной записи. Одного знания номера чужого стола недостаточно для подключения.
    let playerID = getPlayerId(socket);
    let playerRoomsID = readMemoryValue(playersDB, "id", playerID, "rooms");
    let roomID = Number(request.data.roomID);
    //console.log("Player _" + playerID + "_ connecting to room _" + roomID + "_");
    //console.log("Available rooms for player _" + playerID + "_ : _", playerRoomsID+ "_");
    // При подтверждённом членстве устройство получит сведения для перехода из списка комнат к полю.
    if (Array.isArray(playerRoomsID) && playerRoomsID.map(Number).includes(roomID)) {
        let room = {
            id: roomID,
            name: readMemoryValue(roomsDB, "id", roomID, "name"),
            map: readMemoryValue(roomsDB, "id", roomID, "map"),
            adminPlayerID: readMemoryValue(roomsDB, "id", roomID, "adminPlayerID")
        };
        sendToPlayer(playerID, { command: "RoomConnection", room: room, playerID: Number(playerID) });
        //sendRoomState(playerID, roomID);
        logRoom(room.id, "PLAYER_CONNECTED", { playerID: Number(playerID), player: roomActorName(roomsDB.get(Number(room.id)), playerID) });

    // Если связи с комнатой нет, возвращаем ошибку подключения вместо данных партии.
    } else {
        sendToPlayer(playerID, { command: "errRoomConnection", text: "Player is not allowed to connect to this room" });
        logRoom(roomID, "PLAYER_CONNECTION_REJECTED", { playerID: Number(playerID) });
    }
    //console.log("client_connectRoom end");
}


// По просьбе открыть лобби определяет игрока по соединению и отправляет список комнат. После завершения не
// передаёт вызывающему коду отдельного результата.
export async function client_requestLobby(socket, request) {
    //console.log("client_requestLobby start");
    // Список столов составляем для владельца этого соединения.
    let playerID = getPlayerId(socket);
    sendLobby(playerID);
    //console.log("client_requestLobby end");
}

// Пока меняется состав комнаты, соседний запрос не должен сохранить поверх него устаревший список.
const roomMembershipLocks = new Set();
// Новому участнику по возможности назначаем цвет, который ещё никого не обозначает на карте.
const playerColors = ["#c83c35", "#2450d8", "#c4c51c", "#b77a25", "#8a55b4", "#d14f8c", "#279b9b", "#717a83"];
// По номеру обновления клиент отличает новое событие от повторной доставки через другой аккаунт.
let roomUpdateSequence = 0;

// Для списка комнат возвращает краткое описание комнаты без самого пароля.
function roomSummary(room) {
    // Для поиска достаточно кратких сведений о комнате. Игровое поле и личные задания здесь не нужны.
    return {
        id: Number(room.id), name: room.name, map: room.map,
        playersCount: roomMembersForRoom(room).length,
        maxPlayers: Number(room.maxPlayers) || 4,
        hasPassword: Boolean(room.passwordHash),
        adminPlayerID: Number(room.adminPlayerID)
    };
}

// Для интерфейса настроек возвращает видимые параметры следующей партии или null.
export function publicNextGameConfig(config) {
    // Отложенные параметры показываем отдельно, чтобы игрок не принял будущие правила за действующие.
    if (!config) return null;
    return { name: config.name, map: config.map, maxPlayers: Number(config.maxPlayers) || 4,
        hasPassword: Boolean(config.passwordHash), gameSettings: config.gameSettings };
}

// При вступлении возвращает запись участника комнаты с выбранным цветом и начальными данными.
function makeRoomPlayer(player, existingPlayers = []) {
    // Цвет подбираем по уже занятым местам. Начальная запись участника связывает его аккаунт и фигуры в комнате.
    const usedColors = new Set(existingPlayers.map(item => item.color));
    return {
        id: Number(player.id), name: player.name || player.login,
        color: playerColors.find(color => !usedColors.has(color)) ?? playerColors[existingPlayers.length % playerColors.length],
        life: 3, boss: { pos: null, active: true }, generals: [], prisoners: [],
        balance: { playerMoney: 1000, playerMoneyNextMove: 0 }, gloryPoints: 0
    };
}

// Для списка участников возвращает объединённые сведения о членах комнаты без повторов.
export function roomMembersForRoom(room) {
    // В старых комнатах состав может быть записан в нескольких местах. Объединяем участников по личным номерам.
    const known = [...(room.roomMembers ?? []), ...(room.playersState ?? [])];
    // byID — поиск записи по номеру игрока.
    const byID = new Map(known.map(member => [Number(member.id), member]));
    const configuredIDs = room.gameSettings?.nextGameConfig?.gameSettings?.roomPlayerOrder
        ?? room.gameSettings?.roomPlayerOrder ?? room.gameSettings?.playerOrder ?? [];
    // Восстанавливаем отсутствующих участников из профилей, сохраняя известные цвета и данные остальных.
    for (const id of configuredIDs) {
        const playerID = Number(id);
        if (byID.has(playerID)) continue;
        const account = playersDB.get(playerID);
        if (account) byID.set(playerID, makeRoomPlayer(account, [...byID.values()]));
    }
    // В списке возвращается одна карточка на каждого участника.
    return [...byID.values()];
}

// При отказе в действии с комнатой сообщает причину через соединение отправителя. Значение не возвращает.
function sendRoomActionError(socket, text) {
    // Ошибка создания или поиска касается только устройства, отправившего запрос.
    sendToSocket(socket, { command: "roomActionError", text });
}

// Перед созданием или настройкой комнаты отправляет доступные карты вошедшему игроку. Ответ уходит через
// соединение, отдельного результата для вызывающего кода нет.
export function client_requestMapsList(socket) {
    // Список карт нужен вошедшему игроку при создании комнаты. Для выбора не требуется загружать геометрию каждой
    // карты.
    const playerID = Number(getPlayerId(socket));
    if (!playerID || !playersDB.has(playerID)) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы просмотреть карты.");
    const maps = [...mapsDB.values()]
        .filter(map => map?.name != null)
        .sort((a, b) => String(a.name).localeCompare(String(b.name), "ru"))
        .map(map => ({ id: map.id, name: map.name }));
    sendToSocket(socket, { command: "availableMaps", maps });
}

// По поисковой строке находит комнаты по номеру или названию и отправляет краткие результаты. Ответ уходит
// через соединение, отдельного результата для вызывающего кода нет.
export async function client_searchRooms(socket, data = {}) {
    // Пустая строка совпала бы почти со всеми названиями. Требуем часть имени или точный номер.
    const playerID = Number(getPlayerId(socket));
    if (!playerID) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы искать комнаты.");
    const query = String(data.query ?? "").trim().toLowerCase();
    if (!query) return sendRoomActionError(socket, "Введите номер или название комнаты.");
    // Учитываем, состоит ли игрок в комнате. Это влияет на видимость уже начавшейся партии.
    const rooms = [...roomsDB.values()]
        .filter(room => {
            const isMember = roomMembersForRoom(room).some(player => Number(player.id) === playerID);
            // Номер ищем целиком, а для названия достаточно совпадения части текста без учёта регистра.
            const isMatch = String(room.id) === query || String(room.name ?? "").toLowerCase().includes(query);
            const waitingForPlayers = room.gameState?.activePhase === "lobby";
            // Собственные комнаты остаются доступны и после старта. Для остальных проверяем, ждёт ли стол игроков.
            return isMatch && (isMember || waitingForPlayers);
        })
        // Для каждой найденной комнаты вызываем roomSummary и получаем список кратких описаний для игрока.
        .map(roomSummary)
        .slice(0, 20);
    sendToSocket(socket, { command: "roomSearchResults", rooms, query });
}

// При создании комнаты проверяет параметры, сохраняет комнату и добавляет её создателю. При сбое связи с
// игроком пытается отменить создание. Ответ уходит через соединение, отдельного результата для вызывающего
// кода нет.
export async function client_createRoom(socket, data = {}) {
    // Создатель комнаты должен иметь существующий профиль. К нему привяжем первое место и права администратора.
    const playerID = Number(getPlayerId(socket));
    const player = playersDB.get(playerID);
    if (!player) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы создать комнату.");
    // Проверяем название, размер и пароль стола до выделения номера комнаты.
    const name = typeof data.name === "string" ? data.name.trim() : "";
    // maxPlayers — предел числа игроков в комнате.
    const maxPlayers = Number(data.maxPlayers);
    const password = typeof data.password === "string" ? data.password : "";
    if (name.length < 3 || name.length > 40) return sendRoomActionError(socket, "Название комнаты должно содержать от 3 до 40 символов.");
    if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 8) return sendRoomActionError(socket, "Количество игроков должно быть от 2 до 8.");
    if (password.length > 128) return sendRoomActionError(socket, "Пароль комнаты не может быть длиннее 128 символов.");
    // Карта должна существовать на сервере. Иначе позже невозможно будет раздать стартовые территории.
    const mapID = data.mapID;
    const map = [...mapsDB.values()].find(item => String(item.id) === String(mapID));
    if (!map) return sendRoomActionError(socket, "Выберите существующую карту.");

    // Создатель получает первое место. До старта игры эти настройки могут измениться при добавлении людей.
    const roomPlayer = makeRoomPlayer(player);
    const gameSettings = {
        prices: { banditsPrice: -20, generalsPrice: -40, monopolyPrice: 100, territoriesPrice: 50 },
        phaseOrder: ["balance", "move", "attack", "police", "hire"],
        policeRaid: 4, policeRaidMode: "auto", playerOrder: [playerID], playingPlayerIDs: [playerID], playerOrderMode: "manual",
        initialBandits: 20, startingMoney: 1000, startingTerritoryMode: "random",
        policeDepartments: 3, policeDepartmentsMode: "auto", policeBandits: 15,
        policeDepartmentCaptureRule: "none",
        policeDefeatLimit: 8, policeDefeatLimitMode: "auto", gloryToWin: 10, questHandSize: 3
    };
    // Постоянный номер комнаты нужен, чтобы затем связать её с профилем создателя.
    const newRoom = await insertDatabaseObject("rooms", {
        name, map: map.name, maxPlayers,
        passwordHash: password ? hashPassword(password) : null,
        adminPlayerID: playerID,
        gameState: { activePhase: "lobby", activePlayer: 1, policeLevel: 0, turnNumber: 1 },
        gameSettings,
        playersState: [roomPlayer], territoriesState: [], activeTurn: { playerID, hire: [], move: [], attack: [], balance: [] }
    });
    // Только подтверждённую комнату можно добавить в личный список столов.
    if (!newRoom) return sendRoomActionError(socket, "Не удалось создать комнату. Проверьте соединение и попробуйте ещё раз.");

    // Один номер должен встречаться в профиле один раз, даже при повторном обновлении.
    const playerRooms = [...new Set([...(player.rooms ?? []).map(Number), Number(newRoom.id)])];
    const playerSaved = await writeDatabaseValue("players", "id", playerID, "rooms", playerRooms);
    // Если не удалось связать профиль со столом, пытаемся убрать незавершённую комнату из базы.
    if (!playerSaved) {
        await deleteDatabaseObject("rooms", "id", newRoom.id);
        return sendRoomActionError(socket, "Комната создана, но не удалось добавить вас в неё. Попробуйте ещё раз.");
    }
    player.rooms = playerRooms;
    roomsDB.set(Number(newRoom.id), newRoom);
    sendToSocket(socket, { command: "RoomConnection", room: roomSummary(newRoom), playerID });
}

// По этому списку проверяем, что расписание состоит из известных игре фаз.
const CONFIGURABLE_PHASES = ["balance", "move", "attack", "police", "hire"];
// Допустимые границы защищают расчёт начальных ресурсов и полицейских порогов от ошибочных значений формы.
const ROOM_SETTING_LIMITS = {
    initialBandits: [1, 500], startingMoney: [0, 100000000], policeBandits: [1, 500],
    policeDepartments: [0, 200], policeRaid: [1, 1000], policeDefeatLimit: [1, 1000],
    gloryToWin: [1, 1000], questHandSize: [1, 10], policeStationGlory: [0, 1000], policeDepartmentGlory: [0, 1000]
};
// После захвата департамента можно применять только один из поддерживаемых вариантов размещения полиции.
const POLICE_DEPARTMENT_CAPTURE_RULES = new Set(["none", "random_territory", "same_district_other_territory", "replace_on_territory"]);
// По этим названиям игрок поймёт, какое именно поле настроек нужно исправить.
const ROOM_SETTING_LABELS = {
    initialBandits: "стартовые бандиты", startingMoney: "стартовые деньги", policeBandits: "бандиты полиции",
    policeDepartments: "число полицейских департаментов", policeRaid: "порог полицейского рейда",
    policeDefeatLimit: "порог поражения от полиции", gloryToWin: "порог славы для победы", questHandSize: "размер руки квестов",
    policeStationGlory: "слава за уничтожение полицейского участка", policeDepartmentGlory: "слава за уничтожение полицейского департамента"
};

// Перед сохранением приводит настройки к допустимым значениям и возвращает их с учётом состава игроков.
function normalizedRoomSettings(input, existing, players) {
    // Сохраняем существующие параметры, которые форма не меняет. Порядок фаз проверяем как единое расписание.
    const settings = { ...existing };
    const phaseOrder = input.phaseOrder;
    // Проверяем, задан ли порядок фаз списком нужной длины.
    if (!Array.isArray(phaseOrder) || phaseOrder.length !== CONFIGURABLE_PHASES.length
        // Если после исключения повторов число фаз уменьшилось, в очереди есть дубликат.
        || new Set(phaseOrder).size !== CONFIGURABLE_PHASES.length
        // Для каждой обязательной фазы проверяем её наличие в очереди. Если пропущена хотя бы одна, порядок не подходит.
        || CONFIGURABLE_PHASES.some(phase => !phaseOrder.includes(phase))) {
        throw new Error("Укажите каждую фазу ровно один раз.");
    }
    // Никого из комнаты нельзя потерять или поставить в очередь дважды при перестановке мест.
    const playerOrder = (input.roomPlayerOrder ?? players.map(player => Number(player.id))).map(Number);
    const playerIDs = players.map(player => Number(player.id));
    if (playerOrder.length !== playerIDs.length || new Set(playerOrder).size !== playerIDs.length
        || playerIDs.some(id => !playerOrder.includes(id))) {
        throw new Error("Порядок игроков должен содержать всех игроков комнаты ровно один раз.");
    }
    // Отделяем действующих игроков от наблюдателей. Нужны как минимум два участника, состоящих в комнате.
    const playingPlayerIDs = new Set((input.playingPlayerIDs ?? existing.playingPlayerIDs ?? playerIDs).map(Number));
    if ([...playingPlayerIDs].some(id => !playerIDs.includes(id))) throw new Error("Список играющих содержит неизвестного участника.");
    if (playingPlayerIDs.size < 2) throw new Error("Для игры нужно выбрать минимум двух игроков.");
    settings.phaseOrder = [...phaseOrder];
    settings.roomPlayerOrder = [...playerOrder];
    settings.playerOrder = playerOrder.filter(id => playingPlayerIDs.has(id));
    settings.playingPlayerIDs = playerOrder.filter(id => playingPlayerIDs.has(id));
    // Цвет привязан к номеру игрока, поэтому при перестановке мест он останется за тем же владельцем.
    const colorByPlayer = new Map((input.playerColors ?? []).map(item => [Number(item.playerID), String(item.color)]));
    for (const player of players) {
        const color = colorByPlayer.get(Number(player.id));
        if (color && /^#[0-9a-f]{6}$/i.test(color)) player.color = color;
    }
    settings.playerOrderMode = input.playerOrderMode === "random" ? "random" : "manual";
    settings.startingTerritoryMode = input.startingTerritoryMode === "playerChoice" ? "playerChoice" : "random";
    // Каждый числовой параметр проверяем по его собственным границам до запуска партии.
    for (const [key, [min, max]] of Object.entries(ROOM_SETTING_LIMITS)) {
        // В value переводим настройку из формы в число, чтобы проверить допустимый диапазон.
        const value = Number(input[key]);
        if (!Number.isInteger(value) || value < min || value > max) {
            throw new Error(`Проверьте значение настройки «${ROOM_SETTING_LABELS[key]}» (${min}–${max}).`);
        }
        settings[key] = value;
    }
    // При автоматическом режиме порог будет рассчитан при старте по числу игроков.
    for (const [key, autoKey] of [["policeDepartments", "policeDepartmentsMode"], ["policeRaid", "policeRaidMode"], ["policeDefeatLimit", "policeDefeatLimitMode"]]) {
        settings[autoKey] = input[autoKey] === "manual" ? "manual" : "auto";
    }
    // Сверяем выбранное правило захвата департамента со списком допустимых вариантов.
    settings.policeDepartmentCaptureRule = POLICE_DEPARTMENT_CAPTURE_RULES.has(input.policeDepartmentCaptureRule)
        ? input.policeDepartmentCaptureRule : "none";
    // У каждой статьи баланса своё поле. Сохраняем знак, от него зависит, принесёт статья доход или расход.
    const prices = input.prices ?? {};
    // priceKeys — названия ставок доходов и расходов.
    const priceKeys = ["banditsPrice", "generalsPrice", "monopolyPrice", "territoriesPrice"];
    settings.prices = {};
    for (const key of priceKeys) {
        // В value переводим цену в число, чтобы сравнить её с границами ставки.
        const value = Number(prices[key]);
        if (!Number.isInteger(value) || Math.abs(value) > 1000000) throw new Error("Проверьте настройки доходов и расходов.");
        settings.prices[key] = value;
    }
    // Только полностью проверенные настройки передаём к сохранению.
    return settings;
}

// По запросу администратора проверяет параметры комнаты и сохраняет настройки, учитывая уже начатую партию.
// Ответ уходит через соединение, отдельного результата для вызывающего кода нет.
export async function client_updateRoomSettings(socket, data = {}) {
    // Проверяем право автора управлять именно этой комнатой. Смена состава и настроек не должна происходить
    // одновременно.
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(data.roomID);
    const room = roomsDB.get(roomID);
    if (!room || Number(room.adminPlayerID) !== playerID) return sendRoomActionError(socket, "Настройки комнаты может менять только её администратор.");
    if (!roomMembersForRoom(room).some(player => Number(player.id) === playerID)) return sendRoomActionError(socket, "Вы не состоите в этой комнате.");
    if (roomMembershipLocks.has(roomID)) return sendRoomActionError(socket, "Комната сейчас обновляется. Повторите попытку через секунду.");
    roomMembershipLocks.add(roomID);
    try {
    // До начала партии форма меняет текущий стол, во время игры готовит следующий запуск.
    const isLobby = room.gameState?.activePhase === "lobby";
    const name = typeof data.name === "string" ? data.name.trim() : "";
    const maxPlayers = Number(data.maxPlayers);
    const map = [...mapsDB.values()].find(item => String(item.id) === String(data.mapID));
    // Проверяем вместимость и существование карты до изменения названия и правил.
    if (name.length < 3 || name.length > 40) return sendRoomActionError(socket, "Название комнаты должно содержать от 3 до 40 символов.");
    if (!Number.isInteger(maxPlayers) || maxPlayers < 2 || maxPlayers > 8) {
        return sendRoomActionError(socket, "Максимальное число играющих должно быть от 2 до 8.");
    }
    if (!map) return sendRoomActionError(socket, "Выберите существующую карту.");
    // Пустое поле нового пароля само по себе не означает снятие действующего пароля.
    const newPassword = typeof data.newPassword === "string" ? data.newPassword : "";
    if (newPassword.length > 128) return sendRoomActionError(socket, "Пароль комнаты не может быть длиннее 128 символов.");
    // Проверяем общий набор правил и сверяем число играющих с новым пределом мест.
    let gameSettings;
    try { gameSettings = normalizedRoomSettings(data.gameSettings ?? {},
        room.gameSettings?.nextGameConfig?.gameSettings ?? room.gameSettings ?? {}, roomMembersForRoom(room)); }
    catch (error) { return sendRoomActionError(socket, error.message || "Проверьте настройки игры."); }
    delete gameSettings.nextGameConfig;
    if (gameSettings.playingPlayerIDs.length > maxPlayers) return sendRoomActionError(socket, "Число выбранных игроков превышает установленный максимум.");

    // При нескольких правках подряд за основу берём уже отложенную конфигурацию, чтобы не потерять предыдущий
    // выбор.
    const stagedConfig = room.gameSettings?.nextGameConfig;
    const passwordBase = isLobby ? room.passwordHash : stagedConfig?.passwordHash ?? room.passwordHash;
    const nextPasswordHash = data.removePassword ? null : newPassword ? hashPassword(newPassword) : passwordBase ?? null;
    const config = { name, map: map.name, maxPlayers, passwordHash: nextPasswordHash, gameSettings };
    // Сохраняем прежние цвета для сравнения. Исправление одного игрока не должно сбросить цвета остальных.
    const members = roomMembersForRoom(room);
    // previousColors — копия данных до изменений для сравнения.
    const previousColors = new Map(members.map(member => [Number(member.id), member.color]));
    const colors = new Map((data.playerColors ?? []).map(item => [Number(item.playerID), String(item.color)]));
    const allowedColors = /^#[0-9a-f]{6}$/i;
    for (const member of members) {
        const color = colors.get(Number(member.id));
        if (color && allowedColors.test(color)) member.color = color;
    }
    // Сравниваем отдельно параметры партии, цвета и пароль. Изменение любого из них может потребовать записи.
    const previous = isLobby ? room : stagedConfig ?? room;
    const configChanged = previous.name !== name || previous.map !== map.name || Number(previous.maxPlayers) !== maxPlayers
        || JSON.stringify(previous.gameSettings ?? {}) !== JSON.stringify(gameSettings);
    const colorsChanged = members.some(member => previousColors.get(Number(member.id)) !== member.color);
    const passwordChanged = Boolean(data.removePassword && passwordBase) || Boolean(newPassword);
    // В patch собираем поля для базы. В лобби меняем саму комнату, а при идущей партии готовим параметры следующей
    // игры.
    const patch = isLobby ? { ...config, playersState: room.playersState }
        : { gameSettings: { ...(room.gameSettings ?? {}), nextGameConfig: config } };
    // До успешной записи не сообщаем другим участникам, что настройки приняты.
    if (configChanged || passwordChanged || colorsChanged) {
        const saved = await writeDatabaseObject("rooms", "id", roomID, patch);
        if (!saved || saved.databaseError) {
            console.error(`[ROOM SETTINGS] Failed to save room ${roomID}:`, saved?.databaseError ?? "No room row returned");
            return sendRoomActionError(socket, `Не удалось сохранить настройки комнаты: ${saved?.databaseError ?? "строка комнаты не найдена в базе"}`);
        }
    }
    Object.assign(room, patch);
    // В summary готовим краткое описание комнаты для оповещения игроков после изменения настроек.
    const summary = roomSummary(room);
    // Остальным устройствам нужно обновить список участников и сведения о следующей партии.
    for (const member of roomMembersForRoom(room)) {
        sendToPlayer(Number(member.id), { command: "roomSettingsUpdated", room: summary,
            gameSettings: room.gameSettings, nextGameConfig: publicNextGameConfig(room.gameSettings?.nextGameConfig),
            // Передаём состояние игроков и весь состав комнаты. Отметка membersChanged подскажет клиенту обновить меню.
            playersState: room.playersState, roomMembers: members, membersChanged: true });
    }
    } finally {
        roomMembershipLocks.delete(roomID);
    }
}

// При вступлении проверяет доступ, свободные места и пароль, обновляет записи комнаты и игрока. Ответ уходит
// через соединение, отдельного результата для вызывающего кода нет.
export async function client_joinRoom(socket, data = {}) {
    // Проверяем игрока и комнату до изменения их связей. Одновременные вступления в один стол обрабатываем по
    // очереди.
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(data.roomID);
    const room = roomsDB.get(roomID);
    const player = playersDB.get(playerID);
    if (!playerID || !player) return sendRoomActionError(socket, "Войдите в аккаунт, чтобы подключиться к комнате.");
    if (!room) return sendRoomActionError(socket, "Комната не найдена.");
    if (roomMembershipLocks.has(roomID)) return sendRoomActionError(socket, "Комната сейчас обновляется. Попробуйте ещё раз.");
    roomMembershipLocks.add(roomID);
    try {
        // Участник комнаты может не играть в текущей партии. Для проверки повторного входа нужен полный состав.
        const members = roomMembersForRoom(room);
        const currentPlayers = room.playersState ?? [];
        if (members.some(item => Number(item.id) === playerID)) {
            // Если участник уже числится за столом, но комната пропала из профиля, восстанавливаем связь без второго
            // места.
            const playerRooms = (player.rooms ?? []).map(Number);
            if (!playerRooms.includes(roomID)) {
                playerRooms.push(roomID);
                const playerSaved = await writeDatabaseValue("players", "id", playerID, "rooms", playerRooms);
                if (!playerSaved) return sendRoomActionError(socket, "Не удалось восстановить доступ к комнате. Попробуйте ещё раз.");
                player.rooms = playerRooms;
            }
            sendToSocket(socket, { command: "RoomConnection", room: roomSummary(room), playerID });
            return;
        }
        // Приглашение проверяем по получателю. Оно позволяет войти без повторного ввода пароля.
        const isLobby = room.gameState?.activePhase === "lobby";
        const inviteIndex = data.inviteId ? (room.gameState.pendingInvites ?? []).findIndex(item => item.id === data.inviteId && Number(item.playerID) === playerID) : -1;
        const acceptedInvite = inviteIndex >= 0 && Number(data.invitedPlayerID) === playerID;
        if (room.passwordHash && !acceptedInvite && !verifyPassword(String(data.password ?? ""), room.passwordHash)) {
            return sendRoomActionError(socket, "Неверный пароль комнаты.");
        }
        // Добавляем нового участника к комнате. Состав уже идущей партии оставляем прежним.
        const nextMembers = [...members, makeRoomPlayer(player, members)];
        const nextPlayers = isLobby ? nextMembers : currentPlayers;
        const nextSettings = { ...(room.gameSettings ?? {}) };
        // При подготовке следующей партии учитываем и правила, которые администратор успел отложить.
        const staged = nextSettings.nextGameConfig;
        const stagedSettings = { ...(staged?.gameSettings ?? nextSettings) };
        delete stagedSettings.nextGameConfig;
        // Нового участника добавляем в общий список, не нарушая расставленный администратором порядок.
        const priorRoomOrder = stagedSettings.roomPlayerOrder ?? members.map(item => Number(item.id));
        const roomOrder = [...priorRoomOrder.map(Number), playerID];
        stagedSettings.roomPlayerOrder = roomOrder;
        // Если отдельный список играющих ещё не задан, берём копию очереди игроков из отложенных настроек или из
        // комнаты.
        stagedSettings.playingPlayerIDs ??= [...(stagedSettings.playerOrder ?? roomOrder)];
        stagedSettings.playerOrder ??= [...stagedSettings.playingPlayerIDs];
        // В ожидании старта новичок появляется в комнате, но ещё не получает очередь наравне с выбранными игроками.
        if (isLobby) {
            nextSettings.roomPlayerOrder = roomOrder;
            nextSettings.playingPlayerIDs = [...stagedSettings.playingPlayerIDs];
            nextSettings.playerOrder = [...stagedSettings.playerOrder];
            nextSettings.playingPlayerIDs = nextSettings.playingPlayerIDs.filter(id => Number(id) !== playerID);
            nextSettings.playerOrder = nextSettings.playerOrder.filter(id => Number(id) !== playerID);
        // Во время партии готовим его место в настройках следующей игры.
        } else {
            // Готовим данные следующей игры с учётом нового участника, сохраняя уже выбранные параметры.
            nextSettings.nextGameConfig = { name: staged?.name ?? room.name, map: staged?.map ?? room.map,
                maxPlayers: Number(staged?.maxPlayers ?? room.maxPlayers), passwordHash: staged?.passwordHash ?? room.passwordHash ?? null,
                gameSettings: stagedSettings };
        }
        // Принятое приглашение убираем из ожидающих. В личном списке комнат добавляем только одну ссылку.
        const nextGameState = { ...(room.gameState ?? {}) };
        if (acceptedInvite) nextGameState.pendingInvites = (nextGameState.pendingInvites ?? []).filter((_, index) => index !== inviteIndex);
        const playerRooms = [...new Set([...(player.rooms ?? []).map(Number), roomID])];
        // Сначала записываем обновлённый состав комнаты, затем меняем личный список игрока.
        const roomPatch = { playersState: nextPlayers, gameSettings: nextSettings, ...(acceptedInvite ? { gameState: nextGameState } : {}) };
        const roomSaved = await writeDatabaseObject("rooms", "id", roomID, roomPatch);
        if (!roomSaved) return sendRoomActionError(socket, "Не удалось сохранить подключение к комнате.");
        const playerSaved = await writeDatabaseValue("players", "id", playerID, "rooms", playerRooms);
        // Если профиль не удалось сохранить, пытаемся вернуть прежний состав. Иначе комната и профиль расходились бы.
        if (!playerSaved) {
            await writeDatabaseObject("rooms", "id", roomID, { playersState: currentPlayers, gameSettings: room.gameSettings,
                // При подтверждённом приглашении записываем заодно изменённый список приглашений в составе gameState.
                ...(acceptedInvite ? { gameState: room.gameState } : {}) });
            return sendRoomActionError(socket, "Не удалось сохранить ваше подключение. Попробуйте ещё раз.");
        }

        room.playersState = nextPlayers;
        room.roomMembers = nextMembers;
        room.gameSettings = nextSettings;
        // После успешной записи уведомляем участников о новом составе. Вошедшему уже отправлен собственный ответ.
        if (acceptedInvite) room.gameState = nextGameState;
        player.rooms = playerRooms;
        for (const member of nextPlayers) {
            if (Number(member.id) === playerID) continue;
            sendToPlayer(Number(member.id), { command: "roomSettingsUpdated", room: roomSummary(room),
                gameSettings: nextSettings, nextGameConfig: publicNextGameConfig(nextSettings.nextGameConfig),
                // Сообщаем комнате новый состав участников и игроков и просим обновить список в интерфейсе.
                playersState: nextPlayers, roomMembers: nextMembers, membersChanged: true });
        }
        sendToSocket(socket, { command: "RoomConnection", room: roomSummary(room), playerID });
    } finally {
        roomMembershipLocks.delete(roomID);
    }
}

// После входа пересылает игроку ещё не обработанные приглашения. Значение не возвращает.
export function sendPendingRoomInvitations(playerID) {
    // При новом входе доставляем ожидающие приглашения, поступившие, пока устройство было отключено.
    for (const room of roomsDB.values()) {
        const invite = (room.gameState?.pendingInvites ?? []).find(item => Number(item.playerID) === Number(playerID));
        if (!invite) continue;
        // Указываем отправителя, чтобы адресат знал, кто приглашает его к столу.
        const inviter = playersDB.get(Number(invite.invitedBy));
        sendToPlayer(Number(playerID), { command: "roomInvitation", inviteId: invite.id, roomID: Number(room.id),
            roomName: room.name, map: room.map, inviterName: inviter?.name || inviter?.login || "Игрок" });
    }
}

// По просьбе пригласить участника проверяет адресата, сохраняет приглашение и сообщает ему. Ответ уходит
// через соединение, отдельного результата для вызывающего кода нет.
export async function client_invitePlayer(socket, data = {}) {
    // Приглашать других вправе администратор. Игрока ищем по логину, поскольку отображаемые имена могут
    // совпадать.
    const playerID = Number(getPlayerId(socket));
    const room = roomsDB.get(Number(data.roomID));
    const login = String(data.login ?? "").trim().toLowerCase();
    if (!room || Number(room.adminPlayerID) !== playerID) return sendRoomActionError(socket, "Приглашать может только администратор комнаты.");
    const invitee = [...playersDB.values()].find(item => String(item.login ?? "").trim().toLowerCase() === login);
    if (!invitee) return sendRoomActionError(socket, "Игрок с таким логином не найден.");
    // Не предлагаем место самому себе, участнику комнаты или тому, кто ещё не ответил на прошлое приглашение.
    if (Number(invitee.id) === playerID || roomMembersForRoom(room).some(item => Number(item.id) === Number(invitee.id))) return sendRoomActionError(socket, "Этот игрок уже находится в комнате.");
    room.gameState.pendingInvites ??= [];
    if (room.gameState.pendingInvites.some(item => Number(item.playerID) === Number(invitee.id))) return sendRoomActionError(socket, "Приглашение этому игроку уже отправлено.");
    // У каждого приглашения свой номер. Ответ из старого окна не должен принять новое приглашение.
    const invite = { id: randomUUID(), playerID: Number(invitee.id), invitedBy: playerID };
    room.gameState.pendingInvites.push(invite);
    const saved = await writeDatabaseObject("rooms", "id", room.id, { gameState: room.gameState });
    // Если сохранить приглашение не удалось, не оставляем его и среди ожидающих в памяти.
    if (!saved) { room.gameState.pendingInvites.pop(); return sendRoomActionError(socket, "Не удалось сохранить приглашение."); }
    sendToSocket(socket, { command: "roomInviteSent", text: "Приглашение отправлено игроку " + (invitee.name || invitee.login) + "." });
    sendToPlayer(Number(invitee.id), { command: "roomInvitation", inviteId: invite.id, roomID: Number(room.id),
        // Передаём название комнаты, её карту и имя приглашающего, чтобы игрок понимал, куда его зовут.
        roomName: room.name, map: room.map, inviterName: playersDB.get(playerID)?.name || playersDB.get(playerID)?.login || "Игрок" });
}

// После ответа удаляет приглашение. При согласии передаёт запрос на вступление в комнату. Ответ уходит через
// соединение, отдельного результата для вызывающего кода нет.
export async function client_respondRoomInvite(socket, data = {}) {
    // Ответ должен совпасть с приглашением, которое ещё открыто для этого игрока.
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(data.roomID);
    const room = roomsDB.get(roomID);
    if (!room) return sendRoomActionError(socket, "Комната уже недоступна.");
    const inviteIndex = (room.gameState.pendingInvites ?? []).findIndex(item => item.id === data.inviteId && Number(item.playerID) === playerID);
    if (inviteIndex < 0) return sendRoomActionError(socket, "Приглашение уже обработано или истекло.");
    // При отказе удаляем только выбранное приглашение. Остальные предложения остаются доступны.
    if (!data.accept) {
        const invites = [...room.gameState.pendingInvites];
        room.gameState.pendingInvites.splice(inviteIndex, 1);
        if (!await writeDatabaseObject("rooms", "id", roomID, { gameState: room.gameState })) room.gameState.pendingInvites = invites;
        return;
    }
    // При согласии применяем общий порядок вступления, чтобы обновились и профиль, и состав комнаты.
    return client_joinRoom(socket, { roomID, password: "", inviteId: data.inviteId, invitedPlayerID: playerID });
}


// При обновлении лобби собирает комнаты конкретного игрока и отправляет их список. После завершения не
// передаёт вызывающему коду отдельного результата.
export async function sendLobby(playerID) { 
    //console.log("sendLobby for player " + playerID + " start");
    // На стартовом экране показываем столы этой учётной записи по списку из её профиля.
    let playerRoomsID = readMemoryValue(playersDB, "id", playerID, "rooms");
    //console.log("playerRoomsID:", playerRoomsID);
    let playerRooms = [];
    // В n по очереди записываем номера комнат из списка игрока. При отсутствии списка цикл не выполняется.
    for (let n of (playerRoomsID ?? [])) {
        let roomID = n;
        // Пропускаем уже не существующие столы. Для оставшихся указываем название и выбранную карту.
        if (!roomsDB.has(Number(roomID))) continue;
        let roomName = readMemoryValue(roomsDB, "id", n, "name");
        let roomMap = readMemoryValue(roomsDB, "id", n, "map");
        let room = {
            id: roomID,
            name: roomName,
            map: roomMap
        };
        playerRooms.push(room);
        //console.log("sendLobby: playerRooms: ",n, " ", playerRooms);
    }
    sendToPlayer(playerID, { command: "lobby", rooms: playerRooms, playerID: Number(playerID) });
    //console.log("sendLobby for player " + playerID + " end");
}
 






// Когда клиенту нужна карта, находит её в памяти и отправляет данные для отрисовки. После завершения не
// передаёт вызывающему коду отдельного результата.
export async function client_requestMapData(socket, request) { // функция отсылает данные карты любому 
    //console.log("client_requestMapData start");
    // Схему запрашиваемой карты отправляем отдельно от меняющихся данных гарнизонов и игроков.
    console.log(request);
    let roomMapInfo = readMemoryValue(mapsDB, "name", request.data.mapName, "*");

    console.log(roomMapInfo);
    sendToSocket(socket, { command: "mapData", data: roomMapInfo });
    //console.log("client_requestMapData end");
}


// При запросе состояния проверяет доступ к комнате и запускает отправку данных. После завершения не передаёт
// вызывающему коду отдельного результата.
export async function client_requestRoomState(socket, request) { // функция отсылает данные room
    // Проверяем членство перед выдачей состояния. Знание номера комнаты не открывает чужое поле.
    let playerID = getPlayerId(socket);
    let roomID = Number(request.data.roomID);
    
    let playerRoomsID = readMemoryValue(playersDB, "id", playerID, "rooms");
    if (!playerRoomsID.includes(roomID)) {
        sendToPlayer(playerID, { command: "errRoomState", text: "Player is not allowed to access this room" });
        return;
    }
    sendRoomState(playerID, roomID);
}

// Когда игрок запрашивает свои квесты, проверяет принадлежность к комнате и отправляет личные карты. После
// завершения не передаёт вызывающему коду отдельного результата.
export async function client_requestQuestHand(socket, request = {}) {
    // Для получения личной руки проверяем присутствие в партии и отправляем карты только их владельцу.
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(request.data?.roomID);
    const room = roomsDB.get(roomID);
    if (!room || !(room.playersState ?? []).some(player => Number(player.id) === playerID)) return;
    const { sendPlayerQuestHand } = await import("./serverQuests.js");
    sendPlayerQuestHand(playerID, roomID);
}

// Перед отправкой хода возвращает историю найма и доступную отмену, оставляя служебные копии на сервере.
export function publicActiveTurn(activeTurn) {
    // Клиенту нужна доступность отмены, а полная резервная копия остаётся на сервере.
    const turn = activeTurn ?? {};
    // undoSnapshot — снимок начала фазы для отмены действий.
    const undoSnapshot = turn.phaseStartSnapshot;
    // По сохранённому снимку определяем, какую фазу сейчас можно отменить. Сам снимок остаётся на сервере.
    const phaseUndo = undoSnapshot
        // Клиенту достаточно знать название фазы и номер игрока, которому она принадлежит.
        ? { phase: undoSnapshot.phase, playerID: undoSnapshot.playerID }
        // Когда нет снимка начала фазы, передаём null. Клиент не предложит отмену.
        : null;
    // Возвращаем только историю найма и сведения об отмене, не пересылая рабочую копию всей партии.
    return { hire: turn.hire ?? [], phaseUndo };
}


// При входе или повторном подключении отправляет снимок комнаты, активный бой и личные сведения игрока. После
// завершения не передаёт вызывающему коду отдельного результата.
export async function sendRoomState(playerID, RoomID) {
    // Для нового подключения собираем правила, размещение фигур и ход из одной и той же комнаты.
    let roomID = Number(RoomID);
    let roomName = readMemoryValue(roomsDB, "id", roomID, "name");
    let roomMap = readMemoryValue(roomsDB, "id", roomID, "map");
    let gameState = readMemoryValue(roomsDB, "id", roomID, "gameState");
    let gameSettings = readMemoryValue(roomsDB, "id", roomID, "gameSettings");
    let playersState = readMemoryValue(roomsDB, "id", roomID, "playersState");
    let territoriesState = readMemoryValue(roomsDB, "id", roomID, "territoriesState");
    let activeTurn = readMemoryValue(roomsDB, "id", roomID, "activeTurn");
    // Восстанавливаем незаконченный бой из памяти или записи хода. Окно должно открыться на прежнем шаге.
    const activeBattle = activeBattles.get(roomID) ?? activeTurn?.activeBattle ?? null;
    if (activeBattle) activeBattles.set(roomID, activeBattle);
    
    gameState = { ...gameState };
    gameSettings = { ...gameSettings };
    gameState.activePhase = typeof gameState.activePhase === "number"
        ? gameSettings.phaseOrder[gameState.activePhase] : gameState.activePhase;
    gameState.activePlayer = typeof gameState.activePlayer === "number"
        ? gameSettings.playerOrder[gameState.activePlayer-1] : gameState.activePlayer;
    // Во время подготовки показываем игрока, который прямо сейчас расставляет фигуру.
    if (gameState.setup && gameState.setup.stage !== "complete") {
        // setupPlayerID — игрок, ставящий очередную фигуру.
        const setupPlayerID = Number(gameState.setup.activePlayer);
        // setupPlayerIndex — игрок, ставящий очередную фигуру.
        const setupPlayerIndex = gameSettings.playerOrder.findIndex(id => Number(id) === setupPlayerID);
        if (setupPlayerIndex >= 0) {
            gameState.setup.playerIndex = setupPlayerIndex;
            gameState.activePlayer = setupPlayerID;
        }
        gameState.setup.targets = setupTargetsForRoom(roomsDB.get(roomID), setupPlayerID);
    }

    // Каталог для ручной замены квестов нужен только администратору.
    let questCatalog = [];
    if (Number(readMemoryValue(roomsDB, "id", roomID, "adminPlayerID")) === Number(playerID)) {
        const { publicQuestCatalog } = await import("./serverQuests.js");
        questCatalog = publicQuestCatalog(roomsDB.get(roomID));
    }
    // Эти сведения позволяют восстановить экран целиком после входа или обрыва связи.
    let dataToSend = {
        roomID: roomID,
        roomName: roomName,
        roomMap: roomMap,
        maxPlayers: Number(readMemoryValue(roomsDB, "id", roomID, "maxPlayers")) || 4,
        hasPassword: Boolean(readMemoryValue(roomsDB, "id", roomID, "passwordHash")),
        gameState: gameState,
        gameSettings: gameSettings,
        nextGameConfig: publicNextGameConfig(gameSettings.nextGameConfig),
        playersState: playersState,
        roomMembers: roomMembersForRoom(roomsDB.get(roomID)),
        territoriesState: territoriesState,
        adminPlayerID: readMemoryValue(roomsDB, "id", roomID, "adminPlayerID"),
        activeTurn: publicActiveTurn(activeTurn),
        activeBattle: publicBattleState(activeBattle)
    };
    // Личная рука идёт отдельным сообщением, поскольку остальные игроки не должны видеть чужие задания.
    if (questCatalog.length) dataToSend.adminQuestCatalog = questCatalog;
    sendToPlayer(playerID, { command: "roomState", data: dataToSend })
    const { sendPlayerQuestHand } = await import("./serverQuests.js");
    sendPlayerQuestHand(playerID, roomID);
    //sendToSocket(socket, { command: "roomState", data: dataToSend });

}


// При изменении комнаты рассылает участникам однотипное обновление с номером для распознавания повторов.
// После завершения не передаёт вызывающему коду отдельного результата.
export async function sendALL_roomUPD(type, requestData){
    // Одно событие комнаты должно получить один номер для всех подключённых аккаунтов.
    let roomID = (requestData.roomID ?? requestData.id);
    let roomInfo = await readMemoryValue(roomsDB, "id", Number(roomID), "*");
    //console.log(roomInfo);
    let dataToSend = {
        updateID: `${Date.now().toString(36)}-${(++roomUpdateSequence).toString(36)}`,
        phase: type,
        updInfo:requestData
    };
    // Send once to each connected room member, even if IDs use mixed string/number types.
    // Ограничиваем рассылку участниками этой комнаты и отмечаем уже обслуженные номера.
    const roomPlayerIDs = new Set((roomInfo.roomMembers ?? roomInfo.playersState).map(player => Number(player.id)));
    // sentPlayerIDs — получатели, которым уже отправили это обновление.
    const sentPlayerIDs = new Set();
    for (const [playerID, socket] of playerSockets.entries()) {
        // Номера могут быть записаны строкой или числом. Приводим их к одному виду, чтобы не отправить событие одному
        // игроку дважды.
        const normalizedPlayerID = Number(playerID);
        if (!roomPlayerIDs.has(normalizedPlayerID) || sentPlayerIDs.has(normalizedPlayerID)) continue;
        if (sendToSocket(socket, { command: "roomUPD", data: dataToSend })) {
            sentPlayerIDs.add(normalizedPlayerID);
        }
    }

}
