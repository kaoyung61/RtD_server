// Начисление славы и определение исхода партии. Заявку клиента сервер проверяет по собственным данным комнаты.
// Подключаем данные в памяти сервера из ./serverMemory.js.
import { roomsDB } from "../serverMemory.js";
// Результат партии зависит от данных всей комнаты. Объявление победителя нужно и сохранить, и доставить
// игрокам.
import { writeDatabaseObject } from "../serverDatabase.js";
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { DEFAULT_GLORY_TO_WIN } from "./gameConstants.js";

export { DEFAULT_GLORY_TO_WIN };

// При проверке победы возвращает целое число нужных очков славы. Если настройка непригодна, берёт обычный порог.
export function gloryTarget(gameSettings = {}) {
    // У комнаты своя цель по славе. При ошибочной настройке используем общий порог игры.
    const target = Number(gameSettings.gloryToWin);
    // Для положительного числа отбрасываем дробную часть, оставляя минимум одно очко. При пустой или неправильной
    // настройке берём общий порог.
    return Number.isFinite(target) && target > 0 ? Math.max(1, Math.floor(target)) : DEFAULT_GLORY_TO_WIN;
}

// За выполненное условие увеличивает славу игрока. Возвращает сведения о награде либо null, если начисление
// невозможно.
export function awardGlory(roomInfo, playerID, amount, reason) {
    // Очки закрепляются за конкретным участником. Ищем его в партии, за которую выдана награда.
    const player = roomInfo.playersState?.find(item => Number(item.id) === Number(playerID));
    // В points записываем целую часть награды. Отрицательную или нечитаемую сумму заменяем нулём.
    const points = Math.max(0, Math.floor(Number(amount) || 0));
    // Без игрока или очков, а также после завершения партии не выдаём награду. Возвращаем null.
    if (!player || !points || roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return null;

    // Прибавляем очки к прежней славе. Если её не было или она была отрицательной, начинаем с нуля.
    player.gloryPoints = Math.max(0, Number(player.gloryPoints) || 0) + points;
    // Возвращаем номер получателя, размер этой награды, новую общую славу и причину начисления.
    return { playerID: player.id, amount: points, total: player.gloryPoints, reason };
}

// При проверке исхода возвращает число территорий полиции, считая и участки, и департаменты.
export function policeFacilityCount(roomInfo) {
    // И полицейский участок, и департамент занимают по одной территории при проверке конца игры.
    return (roomInfo.territoriesState ?? []).filter(territory =>
        Number(territory.owner) === -1 || Number(territory.owner) === -2).length;
}

// Для разрешения ничьей возвращает копию списка игроков в порядке ходов. Игроки без места в очереди идут в
// конец.
function orderedPlayers(roomInfo) {
    // Порядок хода помогает определить победителя при равной славе. Сортируем копию, не меняя общий список.
    const players = roomInfo.playersState ?? [];
    // order — последовательность для определения очереди.
    const order = (roomInfo.gameSettings?.playerOrder ?? []).map(Number);
    return [...players].sort((a, b) => {
        // Игроков вне очереди ставим после тех, кто участвует в порядке ходов.
        const ai = order.indexOf(Number(a.id));
        // bi — место одного из сравниваемых игроков в очереди.
        const bi = order.indexOf(Number(b.id));
        return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
    });
}

// После исчезновения полиции возвращает лидера по славе или null. При равенстве сохраняет первого по очереди.
function highestGloryPlayer(roomInfo) {
    // При равенстве очков остаётся первый по очереди. Смена лидера требует строго большего результата.
    return orderedPlayers(roomInfo).reduce((winner, player) =>
        !winner || (Number(player.gloryPoints) || 0) > (Number(winner.gloryPoints) || 0) ? player : winner, null);
}

// Когда исход известен, записывает его в комнату и возвращает итог партии, понятный клиенту.
function setGameResult(roomInfo, type, winner, details = {}) {
    // Для итогового окна фиксируем счёт в момент окончания партии.
    roomInfo.gameState ??= {};
    const gloryPoints = Number(winner?.gloryPoints) || 0;
    // Фиксируем исход в gameResult. Его прочитают клиенты при получении итога и при повторном входе.
    roomInfo.gameState.gameResult = {
        type,
        outcome: winner ? "victory" : "defeat",
        winner: winner ? { playerID: winner.id, playerName: winner.name, gloryPoints } : null,
        ...details
    };
    // Keep the existing UI/state field compatible while clients transition to gameResult.
    // Дублируем победителя в gloryWinner для тех частей клиента, которые ещё используют старое поле.
    roomInfo.gameState.gloryWinner = winner ? {
        playerID: winner.id,
        playerName: winner.name,
        gloryPoints,
        target: type === "glory_threshold" ? details.target : null,
        reason: type
    // Если победителя нет, очищаем и старое поле победителя.
    } : null;
    // Сохранение и рассылка должны использовать один и тот же уже определённый итог.
    return roomInfo.gameState.gameResult;
}

// После определения победителя или поражения сохраняет итог и рассылает его комнате. Возвращает признак
// успеха.
async function persistAndBroadcastResult(roomInfo) {
    // Перед объявлением победителя пробуем сохранить результат, чтобы при следующем входе партия осталась
    // завершённой.
    const saved = await writeDatabaseObject("rooms", "id", roomInfo.id, { gameState: roomInfo.gameState });
    if (!saved) return false;
    sendALL_roomUPD("gameResult", { roomID: roomInfo.id,
        gameResult: roomInfo.gameState.gameResult, gloryWinner: roomInfo.gameState.gloryWinner });
    // Теперь вызывающий код может считать публикацию результата успешной.
    return true;
}

// После появления полиции проверяет предел объектов и приоритет победы по славе. Возвращает итог поражения
// либо null.
export async function checkPoliceDefeatAfterAddition(roomInfo, previousCount) {
    // Условие поражения проверяем именно после роста числа полицейских объектов.
    const currentCount = policeFacilityCount(roomInfo);
    if (currentCount <= Number(previousCount)) return null;
    // Для автоматического порога нужен первоначальный размер партии. Выбывание не должно само по себе приблизить
    // поражение.
    const playerCount = Math.max(1, Math.floor(Number(roomInfo.gameSettings?.initialPlayerCount)
        || new Set((roomInfo.gameSettings?.playingPlayerIDs ?? roomInfo.gameSettings?.playerOrder ?? []).map(Number)).size));
    // При ручной настройке берём её значение. Иначе на троих игроков предел составит восемь объектов, то есть
    // трижды три минус один.
    const configuredLimit = Number(roomInfo.gameSettings?.policeDefeatLimit);
    const limit = roomInfo.gameSettings?.policeDefeatLimitMode === "manual" && Number.isFinite(configuredLimit)
        ? Math.max(1, Math.floor(configuredLimit)) : (3 * playerCount) - 1;
    // До достижения предела игра идёт дальше. У завершённой партии второго результата быть не должно.
    if (currentCount < limit || roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return null;
    // A Glory threshold reached before this police phase takes precedence; the client
    // will submit the victory claim and the server will validate it.
    // Достигнутая ранее цель по славе имеет приоритет перед поражением из-за полиции.
    const target = gloryTarget(roomInfo.gameSettings);
    if ((roomInfo.playersState ?? []).some(player => (Number(player.gloryPoints) || 0) >= target)) return null;
    // Фиксируем общее поражение и количество объектов, при котором оно наступило.
    const result = setGameResult(roomInfo, "police_overrun", null, {
        policeCount: currentCount,
        policeLimit: limit,
        playerCount
    });
    // Если результат не удалось сохранить, снимаем неподтверждённое завершение.
    if (!await persistAndBroadcastResult(roomInfo)) {
        delete roomInfo.gameState.gameResult;
        delete roomInfo.gameState.gloryWinner;
        return null;
    }
    // Возвращаем окончательный итог для сообщения о последствиях облавы.
    return result;
}

// По заявке клиента проверяет условие победы и победителя в памяти сервера. При отказе может вернуть
// результат отправки ответа.
export async function client_claimGameVictory(socket, data = {}) {
    // Запрос может прийти с любого устройства. Ответ о проверке направляем именно автору.
    const actorID = Number(getPlayerId(socket));
    const room = roomsDB.get(Number(data.roomID));
    // При проверке заявки отправляет ответ её автору. Возвращает признак отправки.
    const sendResult = payload => sendToPlayer(actorID, {
        command: "gameVictoryClaimResult", roomID: Number(data.roomID), ...payload
    });
    // Участие в этой партии проверяем до обработки заявки на победу.
    if (!room || !(room.gameSettings?.playerOrder ?? []).some(id => Number(id) === actorID)) {
        return sendResult({ ok: false, text: "Игрок не состоит в этой комнате." });
    }
    // Уже объявленный результат не пересчитываем. Делёж награды за общую атаку ещё может изменить лидера.
    if (room.gameState?.gameResult) return sendResult({ ok: true, gameResult: room.gameState.gameResult });
    if (room.gameState?.pendingDoubleAttackGlory) {
        return sendResult({ ok: false, reason: "pendingDoubleAttackGlory", text: "Сначала завершите распределение славы за двойную атаку." });
    }

    // Победа по очкам и победа при исчезновении полиции требуют разных проверок.
    const type = String(data.type ?? "");
    let winner = null;
    let details = {};
    // Сравниваем личный счёт названного игрока с целью комнаты, даже если экран уже показал нужное число.
    if (type === "glory_threshold") {
        const claimedPlayerID = Number(data.winnerID);
        winner = (room.playersState ?? []).find(player => Number(player.id) === claimedPlayerID);
        const target = gloryTarget(room.gameSettings);
        if (!winner || (Number(winner.gloryPoints) || 0) < target) {
            return sendResult({ ok: false, text: "Сервер не подтвердил достижение порога Очков Славы." });
        }
        details = { target };
    // Пока на карте остаётся хоть один объект полиции, завершить партию по её исчезновению нельзя.
    } else if (type === "police_eliminated") {
        if (policeFacilityCount(room) !== 0) {
            return sendResult({ ok: false, text: "На карте ещё остались полицейские объекты." });
        }
        // Если кто-то уже достиг цели по славе, преимущество получает это основание для победы.
        const target = gloryTarget(room.gameSettings);
        // thresholdWinner — первый игрок, достигший порога славы.
        const thresholdWinner = orderedPlayers(room).find(player => (Number(player.gloryPoints) || 0) >= target);
        if (thresholdWinner) {
            return sendResult({ ok: false, reason: "gloryThreshold", text: "Сначала проверяется достижение порога Очков Славы." });
        }
        winner = highestGloryPlayer(room);
        // Для победы после исчезновения полиции нужен определённый лидер.
        if (!winner) return sendResult({ ok: false, text: "Не удалось определить победителя." });
        details = { policeCount: 0, tieBreak: "playerOrder" };
    // Неизвестная причина не может завершить партию.
    } else {
        return sendResult({ ok: false, text: "Неизвестное условие победы." });
    }

    setGameResult(room, type, winner, details);
    // При неудачной записи не подтверждаем победу игрокам. Они должны иметь возможность продолжить проверку.
    if (!await persistAndBroadcastResult(room)) {
        delete room.gameState.gameResult;
        delete room.gameState.gloryWinner;
        return sendResult({ ok: false, text: "Не удалось сохранить результат игры." });
    }
    // Подтверждаем тот же результат, который был разослан комнате.
    return sendResult({ ok: true, gameResult: room.gameState.gameResult });
}
