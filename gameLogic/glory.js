import { roomsDB } from "../serverMemory.js";
import { writeDatabaseObject } from "../serverDatabase.js";
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { DEFAULT_GLORY_TO_WIN } from "./gameConstants.js";

export { DEFAULT_GLORY_TO_WIN };

export function gloryTarget(gameSettings = {}) {
    const target = Number(gameSettings.gloryToWin);
    return Number.isFinite(target) && target > 0 ? Math.max(1, Math.floor(target)) : DEFAULT_GLORY_TO_WIN;
}

export function awardGlory(roomInfo, playerID, amount, reason) {
    const player = roomInfo.playersState?.find(item => Number(item.id) === Number(playerID));
    const points = Math.max(0, Math.floor(Number(amount) || 0));
    if (!player || !points || roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return null;

    player.gloryPoints = Math.max(0, Number(player.gloryPoints) || 0) + points;
    return { playerID: player.id, amount: points, total: player.gloryPoints, reason };
}

export function policeFacilityCount(roomInfo) {
    return (roomInfo.territoriesState ?? []).filter(territory =>
        Number(territory.owner) === -1 || Number(territory.owner) === -2).length;
}

function orderedPlayers(roomInfo) {
    const players = roomInfo.playersState ?? [];
    const order = (roomInfo.gameSettings?.playerOrder ?? []).map(Number);
    return [...players].sort((a, b) => {
        const ai = order.indexOf(Number(a.id));
        const bi = order.indexOf(Number(b.id));
        return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
    });
}

function highestGloryPlayer(roomInfo) {
    return orderedPlayers(roomInfo).reduce((winner, player) =>
        !winner || (Number(player.gloryPoints) || 0) > (Number(winner.gloryPoints) || 0) ? player : winner, null);
}

function setGameResult(roomInfo, type, winner, details = {}) {
    roomInfo.gameState ??= {};
    const gloryPoints = Number(winner?.gloryPoints) || 0;
    roomInfo.gameState.gameResult = {
        type,
        outcome: winner ? "victory" : "defeat",
        winner: winner ? { playerID: winner.id, playerName: winner.name, gloryPoints } : null,
        ...details
    };
    // Keep the existing UI/state field compatible while clients transition to gameResult.
    roomInfo.gameState.gloryWinner = winner ? {
        playerID: winner.id,
        playerName: winner.name,
        gloryPoints,
        target: type === "glory_threshold" ? details.target : null,
        reason: type
    } : null;
    return roomInfo.gameState.gameResult;
}

async function persistAndBroadcastResult(roomInfo) {
    const saved = await writeDatabaseObject("rooms", "id", roomInfo.id, { gameState: roomInfo.gameState });
    if (!saved) return false;
    sendALL_roomUPD("gameResult", { roomID: roomInfo.id,
        gameResult: roomInfo.gameState.gameResult, gloryWinner: roomInfo.gameState.gloryWinner });
    return true;
}

export async function checkPoliceDefeatAfterAddition(roomInfo, previousCount) {
    const currentCount = policeFacilityCount(roomInfo);
    if (currentCount <= Number(previousCount)) return null;
    const playerCount = Math.max(1, Math.floor(Number(roomInfo.gameSettings?.initialPlayerCount)
        || new Set((roomInfo.gameSettings?.playingPlayerIDs ?? roomInfo.gameSettings?.playerOrder ?? []).map(Number)).size));
    const configuredLimit = Number(roomInfo.gameSettings?.policeDefeatLimit);
    const limit = roomInfo.gameSettings?.policeDefeatLimitMode === "manual" && Number.isFinite(configuredLimit)
        ? Math.max(1, Math.floor(configuredLimit)) : (3 * playerCount) - 1;
    if (currentCount < limit || roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return null;
    // A Glory threshold reached before this police phase takes precedence; the client
    // will submit the victory claim and the server will validate it.
    const target = gloryTarget(roomInfo.gameSettings);
    if ((roomInfo.playersState ?? []).some(player => (Number(player.gloryPoints) || 0) >= target)) return null;
    const result = setGameResult(roomInfo, "police_overrun", null, {
        policeCount: currentCount,
        policeLimit: limit,
        playerCount
    });
    if (!await persistAndBroadcastResult(roomInfo)) {
        delete roomInfo.gameState.gameResult;
        delete roomInfo.gameState.gloryWinner;
        return null;
    }
    return result;
}

export async function client_claimGameVictory(socket, data = {}) {
    const actorID = Number(getPlayerId(socket));
    const room = roomsDB.get(Number(data.roomID));
    const sendResult = payload => sendToPlayer(actorID, {
        command: "gameVictoryClaimResult", roomID: Number(data.roomID), ...payload
    });
    if (!room || !(room.gameSettings?.playerOrder ?? []).some(id => Number(id) === actorID)) {
        return sendResult({ ok: false, text: "Игрок не состоит в этой комнате." });
    }
    if (room.gameState?.gameResult) return sendResult({ ok: true, gameResult: room.gameState.gameResult });
    if (room.gameState?.pendingDoubleAttackGlory) {
        return sendResult({ ok: false, reason: "pendingDoubleAttackGlory", text: "Сначала завершите распределение славы за двойную атаку." });
    }

    const type = String(data.type ?? "");
    let winner = null;
    let details = {};
    if (type === "glory_threshold") {
        const claimedPlayerID = Number(data.winnerID);
        winner = (room.playersState ?? []).find(player => Number(player.id) === claimedPlayerID);
        const target = gloryTarget(room.gameSettings);
        if (!winner || (Number(winner.gloryPoints) || 0) < target) {
            return sendResult({ ok: false, text: "Сервер не подтвердил достижение порога Очков Славы." });
        }
        details = { target };
    } else if (type === "police_eliminated") {
        if (policeFacilityCount(room) !== 0) {
            return sendResult({ ok: false, text: "На карте ещё остались полицейские объекты." });
        }
        const target = gloryTarget(room.gameSettings);
        const thresholdWinner = orderedPlayers(room).find(player => (Number(player.gloryPoints) || 0) >= target);
        if (thresholdWinner) {
            return sendResult({ ok: false, reason: "gloryThreshold", text: "Сначала проверяется достижение порога Очков Славы." });
        }
        winner = highestGloryPlayer(room);
        if (!winner) return sendResult({ ok: false, text: "Не удалось определить победителя." });
        details = { policeCount: 0, tieBreak: "playerOrder" };
    } else {
        return sendResult({ ok: false, text: "Неизвестное условие победы." });
    }

    setGameResult(room, type, winner, details);
    if (!await persistAndBroadcastResult(room)) {
        delete room.gameState.gameResult;
        delete room.gameState.gloryWinner;
        return sendResult({ ok: false, text: "Не удалось сохранить результат игры." });
    }
    return sendResult({ ok: true, gameResult: room.gameState.gameResult });
}
