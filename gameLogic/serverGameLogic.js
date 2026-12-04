import { sendToPlayer } from "../serverNetwork.js";
import { sendALL_roomUPD, publicActiveTurn } from "./serverLoginRequest.js";
import { getPlayerId} from "../serverNetwork.js";
import {playersDB, roomsDB, mapsDB, playerSockets, socketPlayers, activeBattles, withRoomStateLock} from "../serverMemory.js";
import {readMemoryValue, updateMemoryValue} from "../serverMemory.js";
import {writeDatabaseObject} from "../serverDatabase.js";
import {mapForRoom} from "./serverGameSetupUtils.js";
import { resolvePolicePhase, releaseDuePrisoners } from "./serverPolice.js";
import { sendQuestEvidence, sendStateQuestEvidence, expireRecaptureWindows } from "./serverQuests.js";
import { logRoom, roomActorName } from "../roomLogger.js";

const phaseAdvancesInProgress = new Set();

function makePhaseSnapshot(roomInfo, phase, playerID) {
    const activeTurn = structuredClone(roomInfo.activeTurn ?? {});
    delete activeTurn.phaseUndoSnapshot;
    delete activeTurn.phaseStartSnapshot;
    const snapshot = {
        phase,
        playerID: Number(playerID),
        gameState: structuredClone(roomInfo.gameState),
        activeTurn,
        playersState: structuredClone(roomInfo.playersState),
        territoriesState: structuredClone(roomInfo.territoriesState)
    };
    if (roomInfo.questState != null) snapshot.questState = structuredClone(roomInfo.questState);
    return snapshot;
}

function changedRecords(before = [], after = [], skip = new Set()) {
    const beforeByID = new Map(before.map(item => [Number(item.id), item]));
    return after.flatMap(item => {
        const old = beforeByID.get(Number(item.id));
        if (!old) return [{ id: item.id, changes: { ...item } }];
        const changes = {};
        const unset = [];
        for (const key of new Set([...Object.keys(old), ...Object.keys(item)])) {
            if (key === "id" || skip.has(key)) continue;
            if (!Object.hasOwn(item, key)) unset.push(key);
            else if (JSON.stringify(old[key]) !== JSON.stringify(item[key])) changes[key] = item[key];
        }
        return Object.keys(changes).length || unset.length ? [{ id: item.id, changes, unset }] : [];
    });
}

function changedGameState(before = {}, after = {}) {
    const changes = {};
    const unset = [];
    const skip = new Set(["activePhase", "activePlayer", "policeLevel", "pendingWageLoss"]);
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (skip.has(key)) continue;
        if (!Object.hasOwn(after, key)) unset.push(key);
        else if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) changes[key] = after[key];
    }
    return { changes, unset };
}




export async function client_requestMove(socket, requestData){
    let playerID = getPlayerId(socket);
    if (activeBattles.has(Number(requestData.roomID))) { return sendToPlayer(playerID, { command: "battleError", code: "battleAlreadyActive", text: "Дождитесь завершения боя." }); }
    let roomInfo = await readMemoryValue(roomsDB, "id", Number(requestData.roomID), "*");
    if (!roomInfo) return sendToPlayer(playerID, { command: "battleError", text: "Комната не найдена." });
    const gameSettings = roomInfo.gameSettings;
    const activePlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    const activePhase = typeof roomInfo.gameState.activePhase === "number"
        ? gameSettings.phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase;
    if (Number(playerID) !== Number(activePlayerID) || activePhase !== "move") {
        return sendToPlayer(playerID, { command: "errMove_Wrong_activePlayer", text: "Сейчас нельзя передвигать фигуры." });
    }

    const fromID = Number(requestData.fromTerrID), toID = Number(requestData.toTerrID);
    const bandits = Number(requestData.bandits);
    const territories = structuredClone(roomInfo.territoriesState ?? []);
    const players = structuredClone(roomInfo.playersState ?? []);
    const source = territories.find(t => Number(t.id) === fromID);
    const destination = territories.find(t => Number(t.id) === toID);
    const player = players.find(p => Number(p.id) === Number(playerID));
    const map = mapForRoom(roomInfo);
    const mapSource = map?.territories?.find(t => Number(t.id) === fromID);
    if (!source || !destination || !player || !mapSource) return sendToPlayer(playerID, { command: "battleError", text: "Территория не найдена." });
    if (Number(source.owner) !== Number(playerID) || Number(destination.owner) !== Number(playerID)
        || !(mapSource.neighbors ?? mapSource.near ?? []).some(id => Number(id) === toID)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Перемещаться можно только на свою соседнюю территорию." });
    }
    const currentBandits = Number(source.bandits) || 0;
    const activeBandits = Number(source.activeBandits) || 0;
    const abandonTerritory = requestData.abandonTerritory === true;
    const sourceBoss = player.boss && Number(player.boss.pos) === fromID;
    const sourceGenerals = (player.generals ?? []).filter(g => Number(g.pos) === fromID);
    const movesBoss = Boolean(requestData.boss);
    const movesGeneral = Boolean(requestData.general);
    const bossCannotMove = sourceBoss && (!movesBoss || player.boss.active !== true);
    const generalsCannotMove = sourceGenerals.length > 1
        || sourceGenerals.some(g => g.active !== true) || (sourceGenerals.length === 1 && !movesGeneral);
    if (abandonTerritory && (currentBandits !== 1 || bandits !== 1 || activeBandits < 1 || bossCannotMove || generalsCannotMove)) {
        return sendToPlayer(playerID, { command: "battleError", code: "moveCannotAbandonTerritory", text: "Для освобождения территории нужно вывести с неё все доступные фигуры, оставив одного бандита." });
    }
    if (!abandonTerritory && (!Number.isInteger(bandits) || bandits < 0 || currentBandits < 1 || bandits > currentBandits - 1 || bandits > activeBandits)) {
        return sendToPlayer(playerID, { command: "battleError", code: "moveMustLeaveBandit", text: "На исходной территории должен остаться хотя бы один бандит." });
    }
    const selected = bandits + Number(movesBoss) + Number(movesGeneral);
    const general = (player.generals ?? []).find(g => Number(g.pos) === fromID);
    if (selected < 1 || (movesBoss && !sourceBoss) || (movesGeneral && !general)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Выбранный отряд больше не находится на исходной территории." });
    }
    if (movesGeneral && (player.generals ?? []).some(g => Number(g.pos) === toID)) {
        return sendToPlayer(playerID, { command: "battleError", text: "На территории уже находится генерал." });
    }
    if (movesBoss) { player.boss.pos = toID; player.boss.active = false; }
    if (movesGeneral) { general.pos = toID; general.active = false; }
    source.bandits = currentBandits - bandits;
    source.activeBandits = Math.max(0, (Number(source.activeBandits) || 0) - bandits);
    if (abandonTerritory) source.owner = 0;
    destination.bandits = (Number(destination.bandits) || 0) + bandits;
    const activeTurn = structuredClone(roomInfo.activeTurn ?? {});
    activeTurn.moveOccurred = true;
    if (activeTurn.phaseUndoSnapshot?.phase === "hire") delete activeTurn.phaseUndoSnapshot;
    const persisted = await writeDatabaseObject("rooms", "id", roomInfo.id, {
        playersState: players, territoriesState: territories, activeTurn
    });
    if (!persisted) return sendToPlayer(playerID, { command: "battleError", text: "Не удалось сохранить перемещение. Состояние игры не изменено." });
    roomInfo.playersState = players;
    roomInfo.territoriesState = territories;
    roomInfo.activeTurn = activeTurn;
    logRoom(roomInfo.id, "MOVE", {
        playerID: Number(playerID), player: roomActorName(roomInfo, playerID),
        fromTerritory: fromID, toTerritory: toID, bandits,
        general: movesGeneral, boss: movesBoss, abandonedTerritory: abandonTerritory
    });
    sendALL_roomUPD("move", {
        roomID: roomInfo.id,
        playerID,
        fromTerrID: fromID,
        toTerrID: toID,
        bandits,
        ...(abandonTerritory ? { abandonedTerrID: fromID } : {}),
        general: movesGeneral,
        boss: movesBoss,
        phaseUndo: publicActiveTurn(activeTurn).phaseUndo ?? null
    });
}



export async function client_requestNextPhase(socket, requestData){
    /*
    sendtoServer("requestNextPhase", {roomID: activeGameState.roomID, playerID: myPlayerInfo.id});
    */
    //console.log(roomsDB)

    let playerID = getPlayerId(socket);
    if (activeBattles.has(Number(requestData.roomID))) { return sendToPlayer(playerID, { command: "battleError", code: "battleAlreadyActive", text: "Дождитесь завершения боя." }); }
    let roomInfo = readMemoryValue(roomsDB, "id", Number(requestData.roomID), "*");

    //console.log(roomInfo)

    if (!roomInfo) return sendToPlayer(playerID, { command: "battleError", text: "Комната не найдена." });
    if (roomInfo.activeTurn?.pendingDoubleAttack) return sendToPlayer(playerID, { command: "battleError", code: "doubleAttackPending", text: "Сначала завершите переговоры о двойной атаке." });
    const gameSettings = roomInfo.gameSettings;
    const activePlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    if (Number(playerID) !== Number(activePlayerID)){ return sendToPlayer(playerID, { command: "errNextPhase_Wrong_activePlayer", text: "Its not your turn!" });}
    const currentPhase = typeof roomInfo.gameState.activePhase === "string"
        ? roomInfo.gameState.activePhase : gameSettings.phaseOrder[roomInfo.gameState.activePhase];
    if (requestData.expectedPhase && requestData.expectedPhase !== currentPhase) return;
    if (currentPhase === "police") return;
    if (roomInfo.gameState.pendingPrisonRelease?.length) {
        return sendToPlayer(playerID, { command: "battleError", text: "Сначала выберите территорию для освобождённых из тюрьмы." });
    }
    if (roomInfo.gameState.pendingWageLoss?.playerID) {
        return sendToPlayer(playerID, { command: "battleError", text: "Сначала выберите территории, с которых уйдут бандиты из-за нехватки на зарплаты." });
    }
    return advanceRoomPhase(roomInfo, currentPhase);
}

export async function advanceRoomPhase(roomInfo, expectedCurrentPhase = null) {
    const roomID = Number(roomInfo.id);
    return withRoomStateLock(roomID, async () => {
        if (phaseAdvancesInProgress.has(roomID)) return false;
        phaseAdvancesInProgress.add(roomID);
        try { return await advanceRoomPhaseInternal(roomInfo, expectedCurrentPhase); }
        finally { phaseAdvancesInProgress.delete(roomID); }
    });
}

async function advanceRoomPhaseInternal(roomInfo, expectedCurrentPhase = null) {
    if (roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return false;
    const phaseRollback = {
        gameState: structuredClone(roomInfo.gameState),
        activeTurn: structuredClone(roomInfo.activeTurn),
        playersState: structuredClone(roomInfo.playersState),
        territoriesState: structuredClone(roomInfo.territoriesState),
        questState: roomInfo.questState == null ? roomInfo.questState : structuredClone(roomInfo.questState)
    };
    roomInfo.gameState.policeLevel ??= 0;
    roomInfo.gameState.turnNumber ??= 1;
    delete roomInfo.gameState.policeCycle;
    delete roomInfo.gameState.pendingPoliceRaids;
    delete roomInfo.gameState.policePhaseRound;
    
    const gameSettings = roomInfo.gameSettings;
    const phaseOrder = gameSettings.phaseOrder;
    const phaseName = typeof roomInfo.gameState.activePhase === "string"
        ? roomInfo.gameState.activePhase : phaseOrder[Number(roomInfo.gameState.activePhase)];
    if (expectedCurrentPhase && phaseName !== expectedCurrentPhase) return false;
    let phaseUndoSnapshot = roomInfo.activeTurn?.phaseUndoSnapshot ?? null;
    if (["move", "hire"].includes(phaseName)
        && roomInfo.activeTurn?.phaseStartSnapshot?.phase === phaseName) {
        phaseUndoSnapshot = roomInfo.activeTurn.phaseStartSnapshot;
    } else if (["attack", "police"].includes(phaseName)) {
        phaseUndoSnapshot = null;
    }
    const currentIndex = phaseOrder.indexOf(phaseName);
    const playerIndex = typeof roomInfo.gameState.activePlayer === "number"
        ? roomInfo.gameState.activePlayer - 1
        : gameSettings.playerOrder.findIndex(id => Number(id) === Number(roomInfo.gameState.activePlayer));
    if (currentIndex < 0 || !phaseOrder.length) {
        console.error("Cannot advance room with unknown phase", roomInfo.id, phaseName, phaseOrder);
        return false;
    }
    const completedPlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? Number(gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1]) : Number(roomInfo.gameState.activePlayer);
    const completedPlayer = roomInfo.playersState.find(player => Number(player.id) === completedPlayerID);
    const completedPlayerEliminated = Boolean(completedPlayer?.eliminated);
    if (phaseName === "attack" && roomInfo.questState) {
        await expireRecaptureWindows(roomInfo, completedPlayerID);
    }
    if (phaseName === "hire" && roomInfo.questState) {
        const hires = (roomInfo.activeTurn?.hire ?? []).filter(item => Number(item.playerID) === completedPlayerID);
        await sendQuestEvidence(roomInfo, { phase: "hire", playerID: completedPlayerID,
            bandits: hires.reduce((sum, item) => sum + (Number(item.bandits) || 0), 0),
            general: hires.some(item => item.general === true) });
    }
    if (roomInfo.questState) await sendStateQuestEvidence(roomInfo, phaseName);
    let nextPhase = phaseOrder[(currentIndex + 1) % phaseOrder.length];
    let nextPlayerIndex = Math.max(0, playerIndex);
    let roundEnded = false;
    const skipEliminatedTurn = completedPlayerEliminated && phaseName === "police";
    if (phaseName === "hire" || skipEliminatedTurn) {
        roomInfo.gameState.completedPlayerTurns = Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0) + 1;
    }
    if (phaseName === "hire" || skipEliminatedTurn) {
        const orderLength = gameSettings.playerOrder.length;
        const nextAliveOffset = Array.from({ length: orderLength }, (_, offset) => offset + 1).find(offset => {
            const candidateID = Number(gameSettings.playerOrder[(Math.max(0, playerIndex) + offset) % orderLength]);
            return !roomInfo.playersState.find(player => Number(player.id) === candidateID)?.eliminated;
        });
        if (nextAliveOffset === undefined) return false;
        nextPlayerIndex = (Math.max(0, playerIndex) + nextAliveOffset) % orderLength;
        roundEnded = Math.max(0, playerIndex) + nextAliveOffset >= orderLength;
        if (roundEnded) roomInfo.gameState.turnNumber += 1;
        nextPhase = phaseOrder[0];
    }
    if (phaseName === "hire" && roomInfo.questState) {
        roomInfo.questState.playerTurnSerials ??= {};
        roomInfo.questState.claimedTurns ??= {};
        const nextPlayerID = Number(gameSettings.playerOrder[nextPlayerIndex]);
        const serialKey = String(nextPlayerID);
        roomInfo.questState.playerTurnSerials[serialKey] = Math.max(0, Number(roomInfo.questState.playerTurnSerials[serialKey]) || 0) + 1;
    }
    roomInfo.gameState.activePlayer = nextPlayerIndex + 1;
    roomInfo.gameState.activePhase = phaseOrder.indexOf(nextPhase);
    if (roomInfo.gameState.activePhase < 0) roomInfo.gameState.activePhase = nextPhase;
    if (roundEnded || skipEliminatedTurn) roomInfo.activeTurn = {
        hire: [], move: [], attack: [], balance: [], moveOccurred: false,
        playerID: gameSettings.playerOrder[nextPlayerIndex],
        stateHire: {}, stateMove: {}, stateAttack: {}, stateBalance: {}
    };
    else roomInfo.activeTurn ??= { hire: [], move: [], attack: [], balance: [] };
    if (phaseUndoSnapshot) roomInfo.activeTurn.phaseUndoSnapshot = phaseUndoSnapshot;
    else delete roomInfo.activeTurn.phaseUndoSnapshot;
    delete roomInfo.activeTurn.phaseStartSnapshot;
    roomInfo.activeTurn.playerID = gameSettings.playerOrder[nextPlayerIndex];
    if (nextPhase === "move") roomInfo.activeTurn.moveOccurred = false;
    if (nextPhase === "attack") {
        roomInfo.activeTurn.attackOccurred = false;
        roomInfo.activeTurn.policeEscalationAttackCount = 0;
        roomInfo.activeTurn.policeAttackOccurred = false;
    }
    if (nextPhase === "hire") roomInfo.activeTurn.hire = [];
    else if (Array.isArray(roomInfo.activeTurn[nextPhase])) roomInfo.activeTurn[nextPhase] = [];
    roomInfo.territoriesState.forEach(terr => {
        terr.activeBandits = terr.bandits;
    });
    let prisonReleaseChoices = [];
    let prisonEvents = [];
    if (nextPhase === "balance") {
        const nextPlayerID = gameSettings.playerOrder[nextPlayerIndex];
        const releaseResult = releaseDuePrisoners(roomInfo, nextPlayerID);
        prisonReleaseChoices = releaseResult.choices;
        prisonEvents = releaseResult.events;
        if (prisonReleaseChoices.length) roomInfo.gameState.pendingPrisonRelease = prisonReleaseChoices;
    }
    roomInfo.playersState.forEach(player => {
        if (player.boss) player.boss.active = true;
        (player.generals ?? []).forEach(general => {
            general.active = true;
        })

    })

    if (["move", "hire"].includes(nextPhase)) {
        const phasePlayerID = gameSettings.playerOrder[nextPlayerIndex];
        roomInfo.activeTurn.phaseStartSnapshot = makePhaseSnapshot(roomInfo, nextPhase, phasePlayerID);
    }

    const phaseValues = { gameState: roomInfo.gameState, activeTurn: roomInfo.activeTurn,
        playersState: roomInfo.playersState, territoriesState: roomInfo.territoriesState };
    if (roomInfo.questState) phaseValues.questState = roomInfo.questState;
    const phaseStateSaved = await writeDatabaseObject("rooms", "id", roomInfo.id, phaseValues);
    if (!phaseStateSaved) {
        console.error(`[GAME] Could not persist phase transition for room ${roomInfo.id}.`);
        Object.assign(roomInfo, phaseRollback);
        roomsDB.set(Number(roomInfo.id), roomInfo);
        return false;
    }
    let dataToSend = {
        roomID: roomInfo.id,
        activePlayer: typeof roomInfo.gameState.activePlayer === "number"
            ? gameSettings.playerOrder[roomInfo.gameState.activePlayer-1] : roomInfo.gameState.activePlayer,
        activePhase: typeof roomInfo.gameState.activePhase === "number"
            ? gameSettings.phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase,
        policeLevel: roomInfo.gameState.policeLevel,
        completedPlayerID,
        completedPhase: phaseName,
        prisonEvents
    }

    if (dataToSend.activePhase === "balance" && !prisonReleaseChoices.length) {
        dataToSend.balance = updatePlayerBalance(dataToSend.activePlayer, dataToSend.roomID);
        const player = roomInfo.playersState.find(p => Number(p.id) === Number(dataToSend.activePlayer));
        player.balance = dataToSend.balance;
        if (dataToSend.balance.moneyShortfall > 0) {
            const available = roomInfo.territoriesState.filter(t => Number(t.owner) === Number(dataToSend.activePlayer))
                .reduce((sum, t) => sum + Math.max(0, Number(t.bandits) || 0), 0);
            const unpaid = Number(dataToSend.balance.unpaidBandits) || 0;
            const needed = unpaid + Math.ceil(unpaid / 2);
            const required = Math.min(needed, available);
            if (required > 0) {
                roomInfo.gameState.pendingWageLoss = { roomID: Number(roomInfo.id), playerID: Number(dataToSend.activePlayer), remaining: required,
                    moneyAfter: dataToSend.balance.playerMoney };
                dataToSend.wageLoss = structuredClone(roomInfo.gameState.pendingWageLoss);
                await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
            } else player.balance.playerMoney = 0;
        }

        await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
        
    }


    dataToSend.roomDelta = {
        gameState: changedGameState(phaseRollback.gameState, roomInfo.gameState),
        players: changedRecords(phaseRollback.playersState, roomInfo.playersState,
            dataToSend.balance ? new Set(["balance"]) : new Set()),
        territories: changedRecords(phaseRollback.territoriesState, roomInfo.territoriesState),
        activeTurn: publicActiveTurn(roomInfo.activeTurn)
    };
    sendALL_roomUPD("nextPhase", dataToSend);
    if (prisonReleaseChoices.length) {
        await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
        await updateMemoryValue(roomsDB, roomInfo.id, "territoriesState", roomInfo.territoriesState);
        const chooserID = Number(dataToSend.activePlayer);
        const choices = prisonReleaseChoices.filter(choice => Number(choice.playerID) === chooserID);
        sendToPlayer(chooserID, { command: "policeReleaseChoice", roomID: roomInfo.id, choices });
        return;
    }
    if (dataToSend.activePhase === "police") {
        await resolvePolicePhase(roomInfo);
        // Police is an automatic phase; continue directly to hiring after resolving it.
        await advanceRoomPhaseInternal(roomInfo);
        return;
    }
    //console.log(roomInfo);

}

export async function client_undoLastPhase(socket, requestData = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomID = Number(requestData.roomID);
    const roomInfo = roomsDB.get(roomID);
    const reject = text => sendToPlayer(playerID, { command: "battleError", text });
    if (!roomInfo || !playerID) return reject("Комната или игрок не найдены.");
    if (Number(roomInfo.adminPlayerID) !== playerID) return reject("Отменить фазу может только администратор комнаты.");
    if (roomInfo.gameState?.gameResult || roomInfo.gameState?.gloryWinner) return reject("В завершённой игре нельзя отменить фазу.");
    if (activeBattles.has(roomID) || roomInfo.activeTurn?.activeBattle || roomInfo.activeTurn?.pendingDoubleAttack) {
        return reject("Сначала завершите бой или переговоры о двойной атаке.");
    }

    const snapshot = roomInfo.activeTurn?.phaseUndoSnapshot;
    if (!snapshot || !["move", "hire"].includes(snapshot.phase)) {
        return reject("Сейчас нет завершённой фазы движения или найма, которую можно отменить.");
    }
    if (roomInfo.gameState?.pendingPrisonRelease?.length || roomInfo.gameState?.pendingWageLoss?.playerID) {
        return reject("Сначала завершите текущий выбор освобождения или потерь.");
    }

    const phaseOrder = roomInfo.gameSettings?.phaseOrder ?? [];
    const currentPhase = typeof roomInfo.gameState?.activePhase === "string"
        ? roomInfo.gameState.activePhase : phaseOrder[Number(roomInfo.gameState?.activePhase)];
    const activePlayerID = typeof roomInfo.gameState?.activePlayer === "number"
        ? Number(roomInfo.gameSettings?.playerOrder?.[roomInfo.gameState.activePlayer - 1])
        : Number(roomInfo.gameState?.activePlayer);
    if (snapshot.phase === "move") {
        if (currentPhase !== "attack" || activePlayerID !== Number(snapshot.playerID)
            || roomInfo.activeTurn?.attackOccurred) {
            return reject("Движение можно отменить только до первой атаки в фазе атаки.");
        }
    } else if (currentPhase !== "balance" && currentPhase !== "move") {
        return reject("Наём можно отменить только до следующего действия движения.");
    } else if (currentPhase === "move" && roomInfo.activeTurn?.moveOccurred) {
        return reject("Наём уже нельзя отменить после начала движения.");
    }

    const snapshotPlayers = new Map((snapshot.playersState ?? []).map(player => [Number(player.id), player]));
    const gloryChanged = (roomInfo.playersState ?? []).some(player =>
        (Number(player.gloryPoints) || 0) !== (Number(snapshotPlayers.get(Number(player.id))?.gloryPoints) || 0));
    if (gloryChanged) return reject("После этой фазы уже начислена слава; отмена недоступна.");

    const beforeUndo = {
        gameState: structuredClone(roomInfo.gameState),
        playersState: structuredClone(roomInfo.playersState),
        territoriesState: structuredClone(roomInfo.territoriesState)
    };

    const restoredActiveTurn = structuredClone(snapshot.activeTurn ?? {});
    delete restoredActiveTurn.phaseUndoSnapshot;
    delete restoredActiveTurn.phaseStartSnapshot;
    const restored = {
        gameState: structuredClone(snapshot.gameState),
        activeTurn: restoredActiveTurn,
        playersState: structuredClone(snapshot.playersState),
        territoriesState: structuredClone(snapshot.territoriesState)
    };
    if (Object.hasOwn(snapshot, "questState")) restored.questState = structuredClone(snapshot.questState);
    const saved = await writeDatabaseObject("rooms", "id", roomID, restored);
    if (!saved) return reject("Не удалось отменить фазу. Состояние комнаты не изменено.");
    Object.assign(roomInfo, restored);

    const activePhase = typeof roomInfo.gameState.activePhase === "number"
        ? phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase;
    const activePlayer = typeof roomInfo.gameState.activePlayer === "number"
        ? roomInfo.gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    await sendALL_roomUPD("phaseUndo", { roomID, undonePhase: snapshot.phase, activePhase, activePlayer,
        policeLevel: roomInfo.gameState.policeLevel,
        roomDelta: {
            gameState: changedGameState(beforeUndo.gameState, roomInfo.gameState),
            players: changedRecords(beforeUndo.playersState, roomInfo.playersState),
            territories: changedRecords(beforeUndo.territoriesState, roomInfo.territoriesState),
            activeTurn: publicActiveTurn(roomInfo.activeTurn)
        } });
    if (roomInfo.questState) {
        const { sendPlayerQuestHand } = await import("./serverQuests.js");
        for (const player of roomInfo.playersState ?? []) sendPlayerQuestHand(player.id, roomID);
    }
}

export async function client_choosePrisonRelease(socket, requestData) {
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(Number(requestData.roomID));
    const choice = roomInfo?.gameState?.pendingPrisonRelease?.find(item => Number(item.playerID) === playerID
        && item.kind === requestData.kind && String(item.raidID) === String(requestData.raidID)
        && (requestData.kind !== "general" || String(item.generalId) === String(requestData.generalId)));
    const territoryID = Number(requestData.territoryID);
    if (!choice || !choice.options.map(Number).includes(territoryID)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Эта территория недоступна для освобождения." });
    }
    const player = roomInfo.playersState.find(item => Number(item.id) === playerID);
    const territory = roomInfo.territoriesState.find(item => Number(item.id) === territoryID);
    if (choice.kind === "boss") {
        player.boss.pos = territoryID;
        player.boss.active = true;
        delete player.boss.inPrison;
        territory.bandits = (Number(territory.bandits) || 0) + (Number(choice.bandits) || 0);
        territory.activeBandits = (Number(territory.activeBandits) || 0) + (Number(choice.bandits) || 0);
        if (Number(choice.bandits) > 0) choice.releasedBandits = Number(choice.bandits);
        const map = [...mapsDB.values()].find(item => item.name === String(roomInfo.map) || String(item.id) === String(roomInfo.map));
        const bossMapTerritory = map?.territories?.find(item => Number(item.id) === territoryID);
        let releasedGenerals = 0;
        for (const generalId of choice.generalIds ?? []) {
            const general = (player.generals ?? []).find(item => String(item.id) === String(generalId));
            if (!general) continue;
            if (!(player.generals ?? []).some(item => item !== general && Number(item.pos) === territoryID)) {
                general.pos = territoryID;
                general.active = true;
                delete general.inPrison;
                releasedGenerals += 1;
                continue;
            }
            const neighbors = (bossMapTerritory?.neighbors ?? bossMapTerritory?.near ?? []).map(Number);
            const options = roomInfo.territoriesState.filter(item => neighbors.includes(Number(item.id))
                && Number(item.owner) === playerID
                && !(player.generals ?? []).some(other => other !== general && Number(other.pos) === Number(item.id)));
            if (options.length) roomInfo.gameState.pendingPrisonRelease.push({ playerID, raidID: choice.raidID,
                kind: "general", generalId, options: options.map(item => Number(item.id)) });
            else player.generals = player.generals.filter(item => item !== general);
        }
        choice.releasedGenerals = releasedGenerals;
    } else {
        const general = (player.generals ?? []).find(item => String(item.id) === String(choice.generalId));
        if (!general) return;
        general.pos = territoryID;
        general.active = true;
        delete general.inPrison;
    }
    roomInfo.gameState.pendingPrisonRelease = roomInfo.gameState.pendingPrisonRelease.filter(item => item !== choice);
    const batch = player.prisoners?.find(item => String(item.raidID) === String(choice.raidID));
    if (batch) {
        if (choice.kind === "boss") {
            batch.boss = false;
            batch.bandits = 0;
            batch.generalIds = roomInfo.gameState.pendingPrisonRelease
                .filter(item => item.raidID === choice.raidID && item.kind === "general")
                .map(item => item.generalId);
        }
        else batch.generalIds = (batch.generalIds ?? []).filter(id => String(id) !== String(choice.generalId));
        if (!batch.boss && !batch.bandits && !batch.generalIds?.length) player.prisoners = player.prisoners.filter(item => item !== batch);
    }
    await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    await updateMemoryValue(roomsDB, roomInfo.id, "territoriesState", roomInfo.territoriesState);
    await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
    sendALL_roomUPD("prisonRelease", { roomID: roomInfo.id,
        prisonEvents: [{ action: "released", playerID, playerName: player.name,
            bandits: choice.kind === "boss" ? Number(choice.releasedBandits) || 0 : 0,
            generals: choice.kind === "boss" ? Number(choice.releasedGenerals) || 0 : 1,
            boss: choice.kind === "boss" }],
        players: [choice.kind === "boss"
            ? { id: player.id, boss: player.boss, prisoners: player.prisoners }
            : { id: player.id, generals: player.generals, prisoners: player.prisoners }],
        territories: choice.kind === "boss"
            ? [{ id: territory.id, bandits: territory.bandits, activeBandits: territory.activeBandits }]
            : [] });
    const nextChoice = roomInfo.gameState.pendingPrisonRelease.find(item => Number(item.playerID) === playerID);
    if (nextChoice) {
        sendToPlayer(playerID, { command: "policeReleaseChoice", roomID: roomInfo.id,
            choices: roomInfo.gameState.pendingPrisonRelease.filter(item => Number(item.playerID) === playerID) });
        return;
    }
    roomInfo.gameState.pendingPrisonRelease = [];
    await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
    const balance = updatePlayerBalance(playerID, roomInfo.id);
    const receivingPlayer = roomInfo.playersState.find(item => Number(item.id) === playerID);
    receivingPlayer.balance = balance;
    await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    sendALL_roomUPD("nextPhase", { roomID: roomInfo.id, activePlayer: playerID, activePhase: "balance",
        policeLevel: roomInfo.gameState.policeLevel, balance,
        roomDelta: { gameState: { changes: {}, unset: ["pendingPrisonRelease"] }, players: [], territories: [], activeTurn: publicActiveTurn(roomInfo.activeTurn) } });
}


export function updatePlayerBalance(PlayerID, roomID)    {
    let roomInfo = readMemoryValue(roomsDB, "id", roomID, "*");
    return calculatePlayerBalance(roomInfo, PlayerID);
}

export function calculatePlayerBalance(roomInfo, PlayerID) {
    let playerInfo = roomInfo.playersState.find(p => Number(p.id) === Number(PlayerID));

    let playerGenerals = playerInfo.generals.length;
    let playerMoney = Number(playerInfo.balance?.playerMoney ?? playerInfo.money ?? 0);
    let playerBandits = 0;
    let playerTerritories = 0;
    let playerMonopoly = 0;

    const regions = new Map();

    roomInfo.territoriesState.forEach(territory => {
        const region = territory.region;

        if (!regions.has(region)) {
            regions.set(region, { total: 0, owned: 0 });
        }

        const group = regions.get(region);
        group.total += 1;

        if (Number(territory.owner) === Number(PlayerID)) {
            playerTerritories += 1;
            playerBandits += territory.bandits;
            group.owned += 1;
        }
    });
    for (const batch of playerInfo.prisoners ?? []) playerBandits += Number(batch.bandits) || 0;

    for (const group of regions.values()) {
        if (group.total > 0 && group.owned === group.total) {
            playerMonopoly += 1;
        }
    }

    let priceInfo = {
        territoriesPrice: roomInfo.gameSettings.prices.territoriesPrice,
        monopolyPrice: roomInfo.gameSettings.prices.monopolyPrice,
        generalsPrice: roomInfo.gameSettings.prices.generalsPrice,
        banditsPrice: roomInfo.gameSettings.prices.banditsPrice
    };

    const legalIncome = 200;
    const nonBanditChange = playerTerritories*priceInfo.territoriesPrice + playerMonopoly*priceInfo.monopolyPrice + legalIncome + playerGenerals*priceInfo.generalsPrice;
    const payPerBandit = Math.max(1, Math.abs(Number(priceInfo.banditsPrice) || 20));
    const affordable = Math.min(playerBandits, Math.max(0, Math.floor((playerMoney + nonBanditChange) / payPerBandit)));
    const unpaidBandits = Math.max(0, playerBandits - affordable);
    const playerMoneyNextMove = nonBanditChange + playerBandits*priceInfo.banditsPrice;
    const rawBalance = playerMoney + playerMoneyNextMove;
    const moneyShortfall = Math.max(0, -rawBalance);
    const playerMoneyAfterPayroll = unpaidBandits > 0
        ? Math.max(0, playerMoney + nonBanditChange + affordable * priceInfo.banditsPrice)
        : Math.max(0, rawBalance);

    let balanceInfo = {
        playerMoney: playerMoneyAfterPayroll,
        playerMoneyNextMove: playerMoneyNextMove,
        moneyShortfall,
        unpaidBandits,
        playerTerritories: playerTerritories,
        playerMonopoly: playerMonopoly,
        playerBandits: playerBandits,
        playerGenerals: playerGenerals,
        legalIncome,
    }
    

    return balanceInfo;
}

export async function client_chooseWageLoss(socket, requestData = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(Number(requestData.roomID));
    const pending = roomInfo?.gameState?.pendingWageLoss;
    const phase = typeof roomInfo?.gameState?.activePhase === "string" ? roomInfo.gameState.activePhase
        : roomInfo?.gameSettings?.phaseOrder?.[Number(roomInfo.gameState.activePhase)];
    console.info("[WAGE LOSS] Получен chooseWageLoss", { playerID, requestData, pending, phase, roomFound: Boolean(roomInfo) });
    if (!roomInfo || !pending || Number(pending.playerID) !== playerID || phase !== "balance") {
        return sendToPlayer(playerID, { command: "battleError", text: "Снятие бандитов сейчас не ожидается. Обновите состояние комнаты." });
    }
    const territory = roomInfo.territoriesState.find(item => Number(item.id) === Number(requestData.territoryID));
    if (!territory || Number(territory.owner) !== playerID || Number(territory.bandits) < 1) {
        return sendToPlayer(playerID, { command: "battleError", text: "Выберите свою территорию, где есть бандиты." });
    }
    const requested = Number(requestData.bandits);
    const territoryBandits = Number(territory.bandits) || 0;
    const removableHere = territoryBandits === 1 ? 1 : territoryBandits - 1;
    if (!Number.isInteger(requested) || requested < 1
        || requested > Math.min(removableHere, Number(pending.remaining) || 0)) {
        return sendToPlayer(playerID, { command: "battleError", text: "Укажите допустимое количество бандитов для снятия." });
    }
    const removed = requested;
    territory.bandits = Math.max(0, Number(territory.bandits) - removed);
    territory.activeBandits = Math.max(0, (Number(territory.activeBandits) || 0) - removed);
    if (territory.bandits === 0) territory.owner = 0;
    pending.remaining -= removed;
    const complete = pending.remaining <= 0;
    if (complete) {
        const player = roomInfo.playersState.find(item => Number(item.id) === playerID);
        player.balance.playerMoney = Number(pending.moneyAfter) || 0;
        const updated = calculatePlayerBalance({ ...roomInfo, playersState: roomInfo.playersState.map(item =>
            Number(item.id) === playerID ? { ...item, balance: { ...item.balance, playerMoney: 0 } } : item) }, playerID);
        player.balance.playerBandits = updated.playerBandits;
        player.balance.playerMoneyNextMove = updated.playerMoneyNextMove;
        delete roomInfo.gameState.pendingWageLoss;
    }
    const territoriesSaved = await updateMemoryValue(roomsDB, roomInfo.id, "territoriesState", roomInfo.territoriesState);
    const playersSaved = await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    const stateSaved = await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
    if (!territoriesSaved || !playersSaved || !stateSaved) {
        return sendToPlayer(playerID, { command: "battleError", text: "Не удалось сохранить выбор потерь." });
    }
    sendALL_roomUPD("wageLoss", { roomID: roomInfo.id, playerID, territoryID: territory.id, removed,
        remaining: pending.remaining, complete,
        territory: { id: territory.id, owner: territory.owner, bandits: territory.bandits, activeBandits: territory.activeBandits },
        playerBalance: complete ? roomInfo.playersState.find(item => Number(item.id) === playerID)?.balance ?? null : null });
    if (complete) await advanceRoomPhase(roomInfo, "balance");
}

export async function client_requestHire(socket, requestData){
    //console.log(requestData);
    let playerID = getPlayerId(socket);
    if (activeBattles.has(Number(requestData.roomID))) { return sendToPlayer(playerID, { command: "battleError", code: "battleAlreadyActive", text: "Дождитесь завершения боя." }); }
    let roomInfo = await readMemoryValue(roomsDB, "id", Number(requestData.roomID), "*");
    //check if request ist ok - sicherheit
    if (!roomInfo) return sendToPlayer(playerID, { command: "battleError", text: "Комната не найдена." });
    const gameSettings = roomInfo.gameSettings;
    const activePlayerID = typeof roomInfo.gameState.activePlayer === "number"
        ? gameSettings.playerOrder[roomInfo.gameState.activePlayer - 1] : roomInfo.gameState.activePlayer;
    const activePhase = typeof roomInfo.gameState.activePhase === "number"
        ? gameSettings.phaseOrder[roomInfo.gameState.activePhase] : roomInfo.gameState.activePhase;
    if (Number(playerID) !== Number(activePlayerID) || activePhase !== "hire") {
        return sendToPlayer(playerID, { command: "errHire_Wrong_activePlayer", text: "Сейчас нельзя нанимать." });
    }
    const hireTerritory = roomInfo.territoriesState.find(t => Number(t.id) === Number(requestData.terrID));
    if (!hireTerritory || Number(hireTerritory.owner) !== Number(playerID)) { return sendToPlayer(playerID, { command: "errHire_Wrong_territoryOwner", text: "Вы не владеете этой территорией." });}

    let playerInfo = roomInfo.playersState.find(p => Number(p.id) === Number(playerID));
    if (!playerInfo) return sendToPlayer(playerID, { command: "battleError", text: "Игрок не найден в комнате." });
    const territoryID = Number(requestData.terrID);
    const hasGeneralHere = (playerInfo.generals ?? []).some(general => Number(general.pos) === territoryID);
    const hasBossHere = Number(playerInfo.boss?.pos) === territoryID;
    if (!hasGeneralHere && !hasBossHere) { return sendToPlayer(playerID, { command: "errHire_Wrong_territoryUnit", text: "You do not have a unit in this territory!" }); }

    const hireBandits = Number(requestData.hireBandits);
    const hireGeneral = requestData.hireGeneral === true;
    if (!Number.isInteger(hireBandits) || hireBandits < 0) {
        return sendToPlayer(playerID, { command: "errHire_BadRequest", text: "Укажите корректное количество бандитов для найма." });
    }

    // Validate the same phase and territory caps shown by the client.
    roomInfo.activeTurn ??= { hire: [] };
    let hireArchive = roomInfo.activeTurn.hire ??= [];
    if (!Array.isArray(hireArchive)) hireArchive = roomInfo.activeTurn.hire = [];
    const totalHiredThisTurn = hireArchive.reduce((sum, hire) => sum + (Number(hire?.bandits) || 0), 0);
    const banditsHiredHere = hireArchive
        .filter(hire => Number(hire?.terrID) === territoryID)
        .reduce((sum, hire) => sum + (Number(hire?.bandits) || 0), 0);
    const generalHiredHere = hireArchive.some(hire => Number(hire?.terrID) === territoryID && hire?.general === true);
    const generalAlreadyHiredThisTurn = hireArchive.some(hire => hire?.general === true);
    const hasActiveGeneralHere = hasGeneralHere && !generalHiredHere;
    const activeGeneralCount = (playerInfo.generals ?? []).filter(general => general.pos !== null && general.pos !== undefined).length;
    const hasLessThan2Generals = activeGeneralCount < 2;
    const mayHireGeneral = hasBossHere && !hasGeneralHere && hasLessThan2Generals && !generalAlreadyHiredThisTurn;
    const territoryBanditLimit = (hasBossHere ? 10 : 0) + (hasActiveGeneralHere ? 5 : 0);
    const maxBandits = Math.max(0, Math.min(
        15 - totalHiredThisTurn,
        territoryBanditLimit - banditsHiredHere
    ));
    if (hireBandits > maxBandits) {
        return sendToPlayer(playerID, { command: "errHire_TooManyBandits", text: `На этой территории сейчас можно нанять не более ${maxBandits} бандитов.` });
    }
    if (hireGeneral && !mayHireGeneral) {
        return sendToPlayer(playerID, { command: "errHire_GeneralUnavailable", text: "На этой территории сейчас нельзя нанять генерала." });
    }
    if (hireBandits === 0 && !hireGeneral) {
        return sendToPlayer(playerID, { command: "errHire_EmptyRequest", text: "Выберите генерала или хотя бы одного бандита для найма." });
    }

    const banditPrice = Math.abs(Number(gameSettings.prices?.banditsPrice) || 0);
    const generalPrice = Math.abs(Number(gameSettings.prices?.generalsPrice) || 0);
    const hireCost = (hireBandits * banditPrice + Number(hireGeneral) * generalPrice) * 2;
    playerInfo.balance ??= { playerMoney: Number(playerInfo.money) || 0, playerMoneyNextMove: 0 };
    const availableMoney = Number(playerInfo.balance.playerMoney ?? playerInfo.money) || 0;
    if (!Number.isFinite(availableMoney) || availableMoney < hireCost) {
        return sendToPlayer(playerID, { command: "hireError", text: "Недостаточно денег для выбранного найма." });
    }

    //HIRE
    let dataToPush={};

    if (hireGeneral) {
        playerInfo.generals.push({ pos: territoryID, active: true });
        dataToPush.general = true;
        playerInfo.balance.playerMoney -= generalPrice * 2;
        playerInfo.balance.playerMoneyNextMove -= generalPrice;
    }

    if (hireBandits > 0){
        let territory = hireTerritory;
        territory.bandits = (Number(territory.bandits) || 0) + hireBandits;
        territory.activeBandits = (Number(territory.activeBandits) || 0) + hireBandits;
        playerInfo.banditsHire = (Number(playerInfo.banditsHire) || 0) - hireBandits;
        dataToPush.bandits = hireBandits;
        playerInfo.balance.playerMoney -= hireBandits * banditPrice * 2;
        playerInfo.balance.playerMoneyNextMove -= banditPrice;

    }

    if (Object.keys(dataToPush).length > 0){
        dataToPush.terrID= requestData.terrID;
        dataToPush.playerID = playerID;
        roomInfo.activeTurn.hire.push(dataToPush);
    }


     //update roomInfo in RAM
    const territorySaved = await updateMemoryValue(roomsDB, roomInfo.id, "territoriesState", roomInfo.territoriesState);
    const playersSaved = await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    const turnSaved = await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    if (!territorySaved || !playersSaved || !turnSaved) {
        return sendToPlayer(playerID, { command: "battleError", text: "Не удалось сохранить найм. Попробуйте ещё раз." });
    }

    const updatedPlayer = roomInfo.playersState.find(pl => Number(pl.id) === Number(playerID));
    sendALL_roomUPD("hire", {
        roomID: roomInfo.id, playerID, terrID: territoryID,
        hireGeneral, hireBandits, balance: updatedPlayer.balance,
        phaseUndo: publicActiveTurn(roomInfo.activeTurn).phaseUndo ?? null
    });
}
