import { randomUUID } from "node:crypto";
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
import { activeBattles, mapsDB, publicBattleState, roomsDB, updateMemoryValue } from "../serverMemory.js";
import { sendALL_roomUPD, publicActiveTurn } from "./serverLoginRequest.js";
import { rollBattleRound } from "./battleEngine.js";
import { advanceRoomPhase } from "./serverGameLogic.js";
import { awardGlory } from "./glory.js";
import { sendQuestEvidence, noteTerritoryCapture } from "./serverQuests.js";
import { logRoom, roomActorName } from "../roomLogger.js";

const numericId = value => Number(value);
const roundsInProgress = new Set();
const sentRoundResults = new Set();

function incrementPoliceEscalationAttackCount(activeTurn) {
    const storedCount = Number(activeTurn.policeEscalationAttackCount);
    const previousCount = Number.isFinite(storedCount)
        ? Math.max(0, storedCount)
        : Number(Boolean(activeTurn.attackOccurred));
    activeTurn.policeEscalationAttackCount = previousCount + 1;
}

function suppressPeacefulRetreatPoliceEscalation(roomInfo) {
    const activeTurn = roomInfo.activeTurn ?? (roomInfo.activeTurn = {});
    const storedCount = Number(activeTurn.policeEscalationAttackCount);
    const previousCount = Number.isFinite(storedCount)
        ? Math.max(0, storedCount)
        : Number(Boolean(activeTurn.attackOccurred));
    activeTurn.policeEscalationAttackCount = Math.max(0, previousCount - 1);
}

function clientRoomState(roomInfo) {
    const gameState = { ...roomInfo.gameState };
    const gameSettings = roomInfo.gameSettings;
    const activeBattle = activeBattles.get(numericId(roomInfo.id)) ?? roomInfo.activeTurn?.activeBattle ?? null;
    gameState.activePhase = typeof gameState.activePhase === "number"
        ? (gameSettings.phaseOrder?.[gameState.activePhase] ?? gameState.activePhase) : gameState.activePhase;
    gameState.activePlayer = typeof gameState.activePlayer === "number"
        ? (gameSettings.playerOrder?.[gameState.activePlayer - 1] ?? gameState.activePlayer) : gameState.activePlayer;
    return {
        roomID: roomInfo.id,
        roomName: roomInfo.name,
        roomMap: roomInfo.map,
        gameState,
        gameSettings,
        adminPlayerID: roomInfo.adminPlayerID ?? null,
        playersState: roomInfo.playersState,
        territoriesState: roomInfo.territoriesState,
        activeTurn: publicActiveTurn(roomInfo.activeTurn),
        activeBattle: activeBattle ? { status: activeBattle.status } : null
    };
}

async function broadcastBattle(roomInfo, battle, event) {
    if (event === "roundComplete" || event === "battleComplete") {
        const resultKey = `${battle.id}:${event}:${battle.rounds?.length ?? 0}`;
        if (sentRoundResults.has(resultKey)) return;
        sentRoundResults.add(resultKey);
        if (sentRoundResults.size > 1000) sentRoundResults.delete(sentRoundResults.values().next().value);
    }
    const update = {
        roomID: roomInfo.id,
        event,
        battle: publicBattleState(battle)
    };
    if (event === "battleStarted") update.phaseUndo = null;
    if (event === "battleComplete" || event === "bossRetreatChoices") update.roomState = clientRoomState(roomInfo);
    await sendALL_roomUPD("attack", update);
}

async function saveActiveBattle(roomInfo, battle) {
    const activeTurn = { ...(roomInfo.activeTurn ?? {}) };
    if (battle && battle.status !== "complete") {
        activeBattles.set(numericId(roomInfo.id), battle);
        activeTurn.activeBattle = battle;
    } else {
        activeBattles.delete(numericId(roomInfo.id));
        delete activeTurn.activeBattle;
    }
    roomInfo.activeTurn = activeTurn;
    return updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", activeTurn);
}

function mapForRoom(roomInfo) {
    const roomMapName = String(roomInfo.map);
    const normalize = value => String(value).replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    return [...mapsDB.values()].find(map => map.name === roomMapName || String(map.id) === roomMapName)
        ?? [...mapsDB.values()].find(map => normalize(map.name) === normalize(roomMapName))
        ?? null;
}

function getTerritory(roomInfo, territoryId) {
    return roomInfo.territoriesState.find(territory => numericId(territory.id) === numericId(territoryId));
}

function getPlayer(roomInfo, playerId) {
    return roomInfo.playersState.find(player => numericId(player.id) === numericId(playerId));
}

function logBattleStarted(roomInfo, battle) {
    const contributors = battle.isDoubleAttack
        ? (battle.attacker.participants ?? []).map(item => ({
            playerID: Number(item.playerID), player: roomActorName(roomInfo, item.playerID),
            fromTerritory: Number(item.territoryID), bandits: Number(item.bandits) || 0,
            generals: item.generals?.length ?? 0, boss: Boolean(item.boss)
        }))
        : [{
            playerID: Number(battle.attackerID), player: roomActorName(roomInfo, battle.attackerID),
            fromTerritory: Number(battle.fromTerrID), bandits: Number(battle.initialAttacker?.bandits) || 0,
            generals: battle.initialAttacker?.generals?.length ?? 0, boss: Boolean(battle.initialAttacker?.boss)
        }];
    logRoom(roomInfo.id, "ATTACK_STARTED", {
        battleID: battle.id, doubleAttack: Boolean(battle.isDoubleAttack), attackers: contributors,
        targetTerritory: Number(battle.toTerrID), targetOwnerID: Number(battle.targetOwnerBefore),
        targetOwner: roomActorName(roomInfo, battle.targetOwnerBefore)
    });
}

function logBattleResult(roomInfo, battle, completed, saved) {
    const defenderID = battle.defender?.playerID ?? battle.defenderID ?? battle.targetOwnerBefore;
    const winner = completed.winner === "attacker"
        ? (battle.isDoubleAttack
            ? (battle.attacker.participants ?? []).map(item => roomActorName(roomInfo, item.playerID)).join(" + ")
            : roomActorName(roomInfo, battle.attackerID))
        : completed.winner === "defender" ? roomActorName(roomInfo, defenderID) : "Draw";
    const finalTerritory = roomInfo.territoriesState?.find(item => Number(item.id) === Number(battle.toTerrID));
    logRoom(roomInfo.id, "BATTLE_RESULT", {
        battleID: battle.id, attackers: battle.isDoubleAttack
            ? (battle.attacker.participants ?? []).map(item => roomActorName(roomInfo, item.playerID))
            : [roomActorName(roomInfo, battle.attackerID)],
        defender: roomActorName(roomInfo, defenderID), winner,
        outcome: completed.winner, fromTerritory: Number(battle.fromTerrID),
        targetTerritory: Number(battle.toTerrID), targetOwnerBefore: Number(battle.targetOwnerBefore),
        targetOwnerAfter: finalTerritory ? Number(finalTerritory.owner) : null,
        rounds: completed.rounds?.length ?? 0, retreatingSide: completed.retreatingSide ?? null,
        status: completed.status, saved
    });
}

function generalIndexesAt(player, territoryId) {
    return player.generals
        .map((general, index) => Number(general.pos) === numericId(territoryId) ? index : -1)
        .filter(index => index >= 0);
}

function makeSide(player, playerId, territoryId, bandits, boss, generalIndexes) {
    return {
        playerID: playerId,
        territoryID: numericId(territoryId),
        bandits: Number(bandits) || 0,
        boss: Boolean(boss),
        bossLife: player ? Number(player.life ?? 3) : 0,
        bossWounded: false,
        generals: [...generalIndexes]
    };
}

function sideParticipant(side) {
    return {
        playerID: Number(side.playerID),
        territoryID: Number(side.territoryID),
        bandits: Number(side.bandits) || 0,
        boss: Boolean(side.boss),
        bossLife: Number(side.bossLife) || 0,
        bossWounded: Boolean(side.bossWounded),
        generals: [...(side.generals ?? [])],
        retreated: false
    };
}

function syncCombinedAttacker(side) {
    const participants = side.participants ?? [];
    const active = participants.filter(participant => !participant.retreated);
    side.bandits = active.reduce((sum, participant) => sum + (Number(participant.bandits) || 0), 0);
    side.generals = active.flatMap(participant => participant.generals.map(index => ({
        playerID: Number(participant.playerID), index: Number(index)
    })));
    side.bossCount = active.filter(participant => participant.boss && !participant.bossWounded).length;
    side.boss = side.bossCount > 0;
    side.bossLife = participants.find(participant => participant.boss || participant.bossWounded)?.bossLife ?? 0;
    side.bossWounded = active.some(participant => participant.bossWounded);
    side.playerIDs = active.map(participant => Number(participant.playerID));
    return side;
}

function neighbors(map, territoryId) {
    return map?.territories?.find(territory => numericId(territory.id) === numericId(territoryId))?.neighbors ?? [];
}

function ownedNeighbors(roomInfo, map, playerId, territoryId) {
    return neighbors(map, territoryId).filter(id => {
        const territory = getTerritory(roomInfo, id);
        return territory && numericId(territory.owner) === numericId(playerId);
    });
}

function sendError(playerId, code, text) {
    if (playerId) sendToPlayer(playerId, { command: "battleError", code, text });
}

function saveRoomState(roomInfo, territoriesState, playersState) {
    roomInfo.territoriesState = territoriesState;
    roomInfo.playersState = playersState;
}

async function persistAndBroadcast(roomInfo, battle, event, territoriesState, playersState) {
    saveRoomState(roomInfo, territoriesState, playersState);
    await broadcastBattle(roomInfo, battle, event);
    return true;
}

function getTargetBandits(territory) {
    // Unowned territories are empty; ignore stale bandit counts in old room records.
    if (numericId(territory.owner) === 0) return 0;
    return Number(territory.bandits) || 0;
}

function configuredPoliceGarrison(roomInfo, owner) {
    const configured = Number(roomInfo.gameSettings?.policeBandits);
    const stationBandits = Number.isFinite(configured) ? Math.max(0, configured) : 15;
    return stationBandits * (Number(owner) === -2 ? 2 : 1);
}

function resolveCapturedDepartment(roomInfo, territoriesState, playersState, departmentTerritoryID, triggerPlayerID) {
    const rule = roomInfo.gameSettings?.policeDepartmentCaptureRule ?? "none";
    if (rule === "none") return;
    const department = territoriesState.find(territory => numericId(territory.id) === numericId(departmentTerritoryID));
    if (!department) return;
    const districtTerritories = territoriesState.filter(territory => numericId(territory.region) === numericId(department.region));
    let station = department;
    if (["random_territory", "same_district_other_territory"].includes(rule)) {
        const candidates = (rule === "random_territory" ? territoriesState : districtTerritories).filter(territory =>
            numericId(territory.id) !== numericId(department.id)
            && numericId(territory.owner) !== -1 && numericId(territory.owner) !== -2);
        if (!candidates.length) return;
        station = candidates[Math.floor(Math.random() * candidates.length)];
    }
    if (["random_territory", "same_district_other_territory", "replace_on_territory"].includes(rule)) {
        const capturedTerritoryID = numericId(station.id);
        const raidID = `department:${Date.now()}:${numericId(triggerPlayerID)}`;
        const completedPlayerTurns = Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0);
        for (const player of playersState) {
            const playerID = numericId(player.id);
            const ownsTerritory = numericId(station.owner) === playerID;
            const bandits = ownsTerritory ? Math.max(0, Number(station.bandits) || 0) : 0;
            const generals = (player.generals ?? []).filter(general => numericId(general.pos) === capturedTerritoryID);
            const bossInTerritory = numericId(player.boss?.pos) === capturedTerritoryID;
            if (!bandits && !generals.length && !bossInTerritory) continue;
            player.prisoners ??= [];
            player.prisoners.push({ raidID, capturedTerritoryID, bandits,
                generalIds: generals.map(general => {
                    general.id ??= `${playerID}:general:${Date.now()}:${(player.generals ?? []).indexOf(general)}`;
                    return general.id;
                }), boss: bossInTerritory, policeTriggerPlayerID: numericId(triggerPlayerID),
                releaseAfterPlayerTurn: numericId(triggerPlayerID),
                releaseOnTurnNumber: Number(roomInfo.gameState.turnNumber ?? 1) + 1,
                prisonPlayerTurnSerial: completedPlayerTurns });
            if (ownsTerritory) { station.owner = 0; station.bandits = 0; station.activeBandits = 0; }
            generals.forEach(general => { general.pos = null; general.active = false; general.inPrison = true; });
            if (bossInTerritory && player.boss) player.boss = { ...player.boss, pos: null, active: false, inPrison: true };
        }
    } else return;
    station.owner = -1;
    station.bandits = Math.max(0, Number(roomInfo.gameSettings?.policeBandits) || 15);
    station.activeBandits = station.bandits;
}

function isPoliceTerritory(territory) {
    return numericId(territory?.owner) === -1 || numericId(territory?.owner) === -2;
}

function hasPoliceGeneral(territory) {
    return isPoliceTerritory(territory);
}

function makeBattle(roomInfo, playerId, request, source, target, map) {
    const attackerPlayer = getPlayer(roomInfo, playerId);
    const defenderPlayer = numericId(target.owner) > 0 ? getPlayer(roomInfo, target.owner) : null;
    const attackerGenerals = generalIndexesAt(attackerPlayer, source.id);
    const abandonTerritory = request.abandonTerritory === true;
    const selectedGeneralIndex = request.general
        ? (Number.isInteger(Number(request.generalIndex)) && attackerGenerals.includes(Number(request.generalIndex))
            ? Number(request.generalIndex) : attackerGenerals[0])
        : null;
    if (request.general && selectedGeneralIndex === undefined) return null;
    const selectedGeneralIndexes = abandonTerritory ? attackerGenerals
        : selectedGeneralIndex === undefined || selectedGeneralIndex === null ? [] : [selectedGeneralIndex];

    const defenderGenerals = defenderPlayer ? generalIndexesAt(defenderPlayer, target.id)
        : hasPoliceGeneral(target) ? [0] : [];
    const attackerBossAtSource = numericId(attackerPlayer.boss?.pos) === numericId(source.id);
    const attackerBoss = abandonTerritory ? attackerBossAtSource : Boolean(request.boss) && attackerBossAtSource;
    const defenderBoss = Boolean(defenderPlayer) && numericId(defenderPlayer.boss?.pos) === numericId(target.id);
    const defenderBandits = getTargetBandits(target);
    const defenderHasUnits = defenderBandits > 0 || defenderBoss || defenderGenerals.length > 0;
    const attackerSide = makeSide(attackerPlayer, playerId, source.id, request.bandits, attackerBoss,
        selectedGeneralIndexes);
    const defenderSide = makeSide(defenderPlayer, target.owner, target.id, defenderBandits, defenderBoss, defenderGenerals);

    const defenderID = defenderPlayer ? numericId(defenderPlayer.id) : numericId(target.owner);
    return {
        id: randomUUID(),
        roomID: numericId(roomInfo.id),
        attackerID: numericId(playerId),
        defenderID,
        fromTerrID: numericId(source.id),
        toTerrID: numericId(target.id),
        sourceBanditsBefore: Number(source.bandits) || 0,
        targetOwnerBefore: numericId(target.owner),
        targetBanditsBefore: Number(target.bandits) || 0,
        mapName: roomInfo.map,
        attacker: attackerSide,
        defender: defenderSide,
        initialAttacker: structuredClone(attackerSide),
        initialDefender: structuredClone(defenderSide),
        selectedBandits: Number(request.bandits) || 0,
        selectedBoss: attackerBoss,
        selectedGeneralIndex: selectedGeneralIndexes[0] ?? null,
        selectedGeneralIndexes,
        abandonTerritory,
        defenderHasUnits,
        policeDefender: !defenderPlayer && isPoliceTerritory(target),
        defenderCanRetreat: defenderPlayer
            ? ownedNeighbors(roomInfo, map, defenderPlayer.id, target.id).length > 0 : false,
        status: "await_rolls",
        rounds: [],
        rollReadyPlayers: [],
        createdAt: Date.now()
    };
}

function makeDoubleAttackBattle(roomInfo, organizerID, organizerRequest, organizerSource, helperID, helperSource,
    helperOffer, target, map) {
    const base = makeBattle(roomInfo, organizerID, organizerRequest, organizerSource, target, map);
    const helperPlayer = getPlayer(roomInfo, helperID);
    const helperGeneralsAtSource = generalIndexesAt(helperPlayer, helperSource.id);
    const helperGeneralIndex = helperOffer.general
        ? (Number.isInteger(Number(helperOffer.generalIndex)) && helperGeneralsAtSource.includes(Number(helperOffer.generalIndex))
            ? Number(helperOffer.generalIndex) : helperGeneralsAtSource[0])
        : null;
    const helperBoss = Boolean(helperOffer.boss) && numericId(helperPlayer.boss?.pos) === numericId(helperSource.id);
    const helperBandits = Number(helperOffer.bandits) || 0;
    const helperSelectedUnits = helperBandits + Number(helperBoss) + Number(helperGeneralIndex !== null && helperGeneralIndex !== undefined);
    const helperSourceUnits = (Number(helperSource.bandits) || 0) + Number(numericId(helperPlayer.boss?.pos) === numericId(helperSource.id))
        + helperGeneralsAtSource.length;
    if (!base || !helperPlayer || helperBandits > Number(helperSource.bandits) || helperSelectedUnits < 1
        || helperSelectedUnits >= helperSourceUnits || (helperOffer.boss && !helperBoss)
        || (helperOffer.general && helperGeneralIndex === undefined)) return null;
    if (numericId(helperSource.owner) !== helperID
        || !neighbors(map, target.id).some(id => numericId(id) === numericId(helperSource.id))) return null;

    const helperSide = makeSide(helperPlayer, helperID, helperSource.id, helperBandits, helperBoss,
        helperGeneralIndex === undefined || helperGeneralIndex === null ? [] : [helperGeneralIndex]);
    base.isDoubleAttack = true;
    base.coAttackerIDs = [Number(organizerID), Number(helperID)];
    base.attacker.participants = [sideParticipant(base.attacker), sideParticipant(helperSide)];
    syncCombinedAttacker(base.attacker);
    base.initialAttacker = structuredClone(base.attacker);
    base.attackerParticipants = base.attacker.participants;
    base.initialAttackerParticipants = structuredClone(base.attacker.participants);
    base.retreatedParticipants = [];
    base.nextAttackerRollerID = Number(organizerID);
    base.helperFromTerrID = Number(helperSource.id);
    base.helperSelectedBandits = helperBandits;
    base.helperSelectedBoss = helperBoss;
    base.helperSelectedGeneralIndex = helperGeneralIndex;
    base.selectedBandits = Number(organizerRequest.bandits) + helperBandits;
    base.selectedBoss = Boolean(organizerRequest.boss || helperBoss);
    base.selectedGeneralIndex = organizerRequest.general ? base.selectedGeneralIndex : helperGeneralIndex;
    return base;
}

function requiredRollPlayers(battle) {
    const attackerRoller = battle.isDoubleAttack ? Number(battle.nextAttackerRollerID) : Number(battle.attackerID);
    return [attackerRoller, battle.defenderID].filter(Boolean).map(Number);
}

function allPlayersReady(battle) {
    return requiredRollPlayers(battle).every(playerId => (battle.rollReadyPlayers ?? []).includes(playerId));
}

async function rollNextRound(roomInfo, battle) {
    const rolled = rollBattleRound(battle);
    if (rolled.pendingRetreatRequest && !rolled.winner) {
        rolled.status = "await_retreat_confirmation";
        rolled.retreatingSide = rolled.pendingRetreatRequest.side;
        await saveActiveBattle(roomInfo, rolled);
        await broadcastBattle(roomInfo, rolled, "retreatConfirmation");
        return;
    }
    if (rolled.winner) {
        rolled.status = "resolving";
        await finishBattle(roomInfo, rolled, { winner: rolled.winner });
        return;
    }
    await saveActiveBattle(roomInfo, rolled);
    await broadcastBattle(roomInfo, rolled, "roundComplete");
}

async function submitRoll(roomInfo, battle, playerId) {
    if (battle.policeDefender && battle.status === "await_rolls"
        && (playerId === Number(battle.attackerID) || playerId === Number(battle.defenderID))) {
        if (roundsInProgress.has(battle.id)) return;
        roundsInProgress.add(battle.id);
        battle.status = "rolling";
        try {
            await saveActiveBattle(roomInfo, battle);
            await rollNextRound(roomInfo, battle);
        } finally {
            roundsInProgress.delete(battle.id);
        }
        return;
    }
    if (!requiredRollPlayers(battle).includes(playerId)) {
        return sendError(playerId, "battleWrongPlayer", "Вы не участвуете в этом бою.");
    }
    if (battle.status !== "await_rolls") {
        return sendError(playerId, "battleNotReady", "Сейчас нельзя бросить кубики.");
    }
    battle.rollReadyPlayers ??= [];
    if (battle.rollReadyPlayers.includes(playerId)) return;

    battle.rollReadyPlayers.push(playerId);
    if (allPlayersReady(battle)) {
        if (roundsInProgress.has(battle.id)) return;
        roundsInProgress.add(battle.id);
        battle.status = "rolling";
        try {
            await saveActiveBattle(roomInfo, battle);
            await rollNextRound(roomInfo, battle);
        } finally {
            roundsInProgress.delete(battle.id);
        }
    } else {
        await saveActiveBattle(roomInfo, battle);
        if (battle.status === "await_rolls") await broadcastBattle(roomInfo, battle, "rollReady");
    }
}

export async function client_requestAttack(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    if (!playerId || !roomInfo) return sendError(playerId, "battleRoomMissing", "Комната или игрок не найдены.");
    if (activeBattles.has(numericId(roomInfo.id))) return sendError(playerId, "battleAlreadyActive", "В этой комнате уже идёт бой.");
    if (roomInfo.activeTurn?.pendingDoubleAttack) return sendError(playerId, "doubleAttackPending", "Сначала завершите переговоры о двойной атаке.");

    const activePlayer = roomInfo.gameSettings.playerOrder?.[roomInfo.gameState.activePlayer - 1];
    const activePhase = roomInfo.gameSettings.phaseOrder?.[roomInfo.gameState.activePhase];
    if (!(roomInfo.gameSettings.playingPlayerIDs ?? roomInfo.gameSettings.playerOrder).map(Number).includes(playerId)) {
        return sendError(playerId, "battlePlayerDisabled", "Вы отключены от игры администратором.");
    }
    if (numericId(activePlayer) !== playerId || activePhase !== "attack") {
        return sendError(playerId, "battleWrongTurn", "Сейчас нельзя начать атаку.");
    }

    const source = getTerritory(roomInfo, request.fromTerrID);
    const target = getTerritory(roomInfo, request.toTerrID);
    const map = mapForRoom(roomInfo);
    const player = getPlayer(roomInfo, playerId);
    const bandits = Number(request.bandits);
    if (!source || !target || !player || !map || !Number.isInteger(bandits) || bandits < 0) {
        return sendError(playerId, "battleBadRequest", "Не удалось определить отряд или территории.");
    }
    if (numericId(source.owner) !== playerId || numericId(target.owner) === playerId) {
        return sendError(playerId, "battleBadTerritory", "Выберите свою территорию и соседнюю цель.");
    }
    if (!neighbors(map, source.id).some(id => numericId(id) === numericId(target.id))) {
        return sendError(playerId, "battleNotNeighbors", "Целевая территория должна быть соседней.");
    }

    const generalsAtSource = generalIndexesAt(player, source.id);
    const bossAtSource = numericId(player.boss?.pos) === numericId(source.id);
    const abandonTerritory = request.abandonTerritory === true;
    const selectedGeneralIndex = request.general
        ? (Number.isInteger(Number(request.generalIndex)) && generalsAtSource.includes(Number(request.generalIndex))
            ? Number(request.generalIndex) : generalsAtSource[0])
        : null;
    const selectedBoss = abandonTerritory ? bossAtSource : Boolean(request.boss) && bossAtSource;
    const selectedGeneralIndexes = abandonTerritory ? generalsAtSource
        : selectedGeneralIndex === undefined || selectedGeneralIndex === null ? [] : [selectedGeneralIndex];
    const selectedGeneralCount = selectedGeneralIndexes.length;
    const selectedUnits = bandits + Number(selectedBoss) + selectedGeneralCount;
    const sourceUnits = (Number(source.bandits) || 0) + Number(bossAtSource) + generalsAtSource.length;
    const invalidForce = abandonTerritory
        ? !Number.isInteger(bandits) || bandits !== (Number(source.bandits) || 0) || selectedUnits < 1 || selectedUnits !== sourceUnits
        : (Number(source.bandits) || 0) < 1 || bandits > (Number(source.bandits) || 0) - 1 || selectedUnits < 1 || selectedUnits >= sourceUnits;
    if (invalidForce) {
        return sendError(playerId, "battleMustLeaveBandit", abandonTerritory
            ? "Для атаки всем отрядом выберите все фигуры на исходной территории."
            : "Для атаки оставьте хотя бы одного бандита на исходной территории.");
    }
    if (numericId(target.owner) === 0 && bandits < 3) {
        return sendError(playerId, "battleEmptyNeedsThreeBandits", "Для захвата пустой территории отправьте не менее трёх бандитов.");
    }
    if (!abandonTerritory && Boolean(request.boss) && !bossAtSource) return sendError(playerId, "battleBossMissing", "Босса нет на исходной территории.");
    if (!abandonTerritory && Boolean(request.general) && selectedGeneralIndex === undefined) return sendError(playerId, "battleGeneralMissing", "Генерала нет на исходной территории.");

    const battle = makeBattle(roomInfo, playerId, { ...request, bandits }, source, target, map);
    if (!battle) return sendError(playerId, "battleGeneralMissing", "Не удалось выбрать генерала для атаки.");

    roomInfo.activeTurn ??= {};
    incrementPoliceEscalationAttackCount(roomInfo.activeTurn);
    roomInfo.activeTurn.attackOccurred = true;
    if (numericId(target.owner) === -1 || numericId(target.owner) === -2) {
        roomInfo.activeTurn.policeAttackOccurred = true;
    }
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);

    if (!battle.defenderHasUnits) {
        battle.status = "fighting";
        battle.winner = "attacker";
        battle.attacker = battle.initialAttacker;
        battle.defender = battle.initialDefender;
        await saveActiveBattle(roomInfo, battle);
        logBattleStarted(roomInfo, battle);
        return finishBattle(roomInfo, battle, { winner: "attacker", captureEmpty: true });
    }

    await saveActiveBattle(roomInfo, battle);
    logBattleStarted(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "battleStarted");
}

function validContribution(roomInfo, playerID, territoryID, selection, target, map) {
    if (!selection || typeof selection !== "object" || !target || !map) return false;
    const player = getPlayer(roomInfo, playerID);
    const source = getTerritory(roomInfo, territoryID);
    if (!player || !source || numericId(source.owner) !== Number(playerID)
        || !neighbors(map, target.id).some(id => numericId(id) === numericId(source.id))) return false;
    const bandits = Number(selection.bandits);
    if (!Number.isInteger(bandits) || bandits < 0 || (Number(source.bandits) || 0) < 1 || bandits > (Number(source.bandits) || 0) - 1) return false;
    const generals = generalIndexesAt(player, source.id);
    const generalIndex = selection.general
        ? (Number.isInteger(Number(selection.generalIndex)) && generals.includes(Number(selection.generalIndex)) ? Number(selection.generalIndex) : generals[0])
        : null;
    const boss = Boolean(selection.boss) && numericId(player.boss?.pos) === numericId(source.id);
    if (selection.boss && !boss || selection.general && generalIndex === undefined) return false;
    const selected = bandits + Number(boss) + Number(generalIndex !== null && generalIndex !== undefined);
    const total = (Number(source.bandits) || 0) + generals.length + Number(numericId(player.boss?.pos) === numericId(source.id));
    if (selected < 1 || selected >= total) return false;
    return true;
}

function sendDouble(playerID, data) {
    sendToPlayer(Number(playerID), { command: "doubleAttack", ...data });
}

async function startDoubleAttack(roomInfo, pending) {
    const map = mapForRoom(roomInfo);
    const target = getTerritory(roomInfo, pending.targetID);
    const source = getTerritory(roomInfo, pending.organizerRequest.fromTerrID);
    const helperSource = getTerritory(roomInfo, pending.helperTerrID);
    if (!target || !source || !helperSource || !validContribution(roomInfo, pending.organizerID, source.id, pending.organizerRequest, target, map)
        || !validContribution(roomInfo, pending.helperID, helperSource.id, pending.offer, target, map)) {
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.organizerID, { event: "error", text: "Состав отряда или территория изменились; двойная атака отменена." });
        return;
    }
    if (numericId(target.owner) === 0 && Number(pending.organizerRequest.bandits) + Number(pending.offer.bandits) < 3) {
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.organizerID, { event: "error", text: "Для захвата пустой территории нужно отправить вместе не менее трёх бандитов." });
        return;
    }
    const battle = makeDoubleAttackBattle(roomInfo, pending.organizerID, pending.organizerRequest, source,
        pending.helperID, helperSource, pending.offer, target, map);
    if (!battle) return sendDouble(pending.organizerID, { event: "error", text: "Не удалось сформировать общую атакующую армию." });
    incrementPoliceEscalationAttackCount(roomInfo.activeTurn);
    roomInfo.activeTurn.attackOccurred = true;
    if (numericId(target.owner) === -1 || numericId(target.owner) === -2) {
        roomInfo.activeTurn.policeAttackOccurred = true;
    }
    roomInfo.activeTurn.pendingDoubleAttack = null;
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    if (!battle.defenderHasUnits) {
        battle.status = "fighting"; battle.winner = "attacker";
        await saveActiveBattle(roomInfo, battle);
        logBattleStarted(roomInfo, battle);
        return finishBattle(roomInfo, battle, { winner: "attacker", captureEmpty: true });
    }
    await saveActiveBattle(roomInfo, battle);
    logBattleStarted(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "battleStarted");
}

export async function client_requestDoubleAttack(socket, request) {
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    if (!roomInfo || !playerID) return sendError(playerID, "battleRoomMissing", "Комната или игрок не найдены.");
    if (activeBattles.has(numericId(roomInfo.id)) || roomInfo.activeTurn?.pendingDoubleAttack) return sendError(playerID, "doubleAttackBusy", "В комнате уже идёт бой или переговоры.");
    const activePlayer = roomInfo.gameSettings.playerOrder?.[roomInfo.gameState.activePlayer - 1];
    if (numericId(activePlayer) !== playerID || roomInfo.gameSettings.phaseOrder?.[roomInfo.gameState.activePhase] !== "attack") return sendError(playerID, "battleWrongTurn", "Сейчас нельзя начать атаку.");
    if (!(roomInfo.gameSettings.playingPlayerIDs ?? roomInfo.gameSettings.playerOrder).map(Number).includes(playerID)) return sendError(playerID, "battlePlayerDisabled", "Вы отключены от игры администратором.");
    const target = getTerritory(roomInfo, request.toTerrID), organizerSource = getTerritory(roomInfo, request.fromTerrID), helperSource = getTerritory(roomInfo, request.helperTerrID);
    const map = mapForRoom(roomInfo), helperID = Number(helperSource?.owner);
    if (!target || !organizerSource || !helperSource || !map || !request.organizer || !request.offer || !helperID || helperID <= 0 || helperID === playerID || helperID === numericId(target.owner)) return sendError(playerID, "doubleAttackInvalidHelper", "Выберите соседнюю территорию другого игрока.");
    if (numericId(target.owner) === playerID || !validContribution(roomInfo, playerID, organizerSource.id, request.organizer, target, map)
        || !validContribution(roomInfo, helperID, helperSource.id, request.offer, target, map)) return sendError(playerID, "doubleAttackInvalidForce", "Выбранный состав не может выступить в атаке.");
    if (numericId(target.owner) === 0 && Number(request.organizer.bandits) + Number(request.offer.bandits) < 3) return sendError(playerID, "battleEmptyNeedsThreeBandits", "Для захвата пустой территории нужно отправить вместе не менее трёх бандитов.");
    const pending = { id: randomUUID(), organizerID: playerID, helperID, invitedHelperID: helperID, helperTerrID: numericId(helperSource.id), targetID: numericId(target.id), organizerRequest: request.organizer, offer: request.offer, offerFromID: playerID, recipientID: helperID };
    roomInfo.activeTurn ??= {};
    roomInfo.activeTurn.pendingDoubleAttack = pending;
    if (roomInfo.questState) {
        const targetIsPlayer = roomInfo.playersState.some(player => Number(player.id) === Number(target.owner));
        await sendQuestEvidence(roomInfo, { phase: "attack", playerID, doubleAttack: "propose", success: false,
            player: targetIsPlayer, policeTarget: Number(target.owner) < 0, freeTarget: Number(target.owner) === 0 });
    }
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    sendDouble(helperID, { event: "offer", roomID: roomInfo.id, negotiationID: pending.id, organizerID: playerID,
        fromTerrID: numericId(organizerSource.id), helperTerrID: pending.helperTerrID, targetID: pending.targetID,
        organizerRequest: pending.organizerRequest, offer: pending.offer, offerFromID: pending.offerFromID, counter: false });
    sendDouble(playerID, { event: "waiting", negotiationID: pending.id });
}

export async function client_respondDoubleAttack(socket, request) {
    const playerID = Number(getPlayerId(socket)), roomInfo = roomsDB.get(numericId(request.roomID));
    const pending = roomInfo?.activeTurn?.pendingDoubleAttack;
    if (!pending || pending.id !== request.negotiationID || Number(pending.recipientID) !== playerID) return sendError(playerID, "doubleAttackNotYourOffer", "Это предложение уже закрыто или адресовано другому игроку.");
    if (request.action === "decline") {
        if (roomInfo.questState) {
            const target = getTerritory(roomInfo, pending.targetID);
            const targetIsPlayer = roomInfo.playersState.some(player => Number(player.id) === Number(target?.owner));
            await sendQuestEvidence(roomInfo, { phase: "attack", playerID, doubleAttack: "decline", success: false,
                player: targetIsPlayer, policeTarget: Number(target?.owner) < 0, freeTarget: Number(target?.owner) === 0 });
        }
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.organizerID, { event: "declined", roomID: roomInfo.id, negotiationID: pending.id, organizerRequest: pending.organizerRequest });
        return;
    }
    if (request.action === "cancel") {
        roomInfo.activeTurn.pendingDoubleAttack = null;
        await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
        sendDouble(pending.invitedHelperID, { event: "cancelled", negotiationID: pending.id });
        return;
    }
    if (request.action === "counter") {
        const map = mapForRoom(roomInfo), target = getTerritory(roomInfo, pending.targetID);
        if (playerID !== Number(pending.organizerID) && playerID !== Number(pending.invitedHelperID)) return sendError(playerID, "doubleAttackWrongParty", "Вы не участвуете в этих переговорах.");
        const isOrganizer = playerID === Number(pending.organizerID);
        const territoryID = isOrganizer ? pending.organizerRequest.fromTerrID : pending.helperTerrID;
        const source = getTerritory(roomInfo, territoryID);
        if (!validContribution(roomInfo, playerID, source?.id, request.offer, target, map)) return sendError(playerID, "doubleAttackInvalidForce", "Такой состав не может участвовать в атаке.");
        if (isOrganizer) pending.organizerRequest = request.offer;
        else pending.offer = request.offer;
        pending.offerFromID = playerID;
        pending.recipientID = isOrganizer ? Number(pending.invitedHelperID) : Number(pending.organizerID);
        sendDouble(pending.recipientID, { event: "offer", roomID: roomInfo.id, negotiationID: pending.id, organizerID: pending.organizerID,
            fromTerrID: numericId(getTerritory(roomInfo, pending.organizerRequest.fromTerrID)?.id), helperTerrID: pending.helperTerrID,
            targetID: pending.targetID, organizerRequest: pending.organizerRequest,
            offer: pending.offer, offerFromID: pending.offerFromID, counter: true });
        return updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    }
    if (request.action === "accept") {
        if (pending.offerFromID === playerID) return sendError(playerID, "doubleAttackSelfAccept", "Нельзя принять собственное предложение.");
        // The ally is fixed by the originally invited player; only the proposer may change the force.
        pending.helperID = Number(pending.invitedHelperID);
        return startDoubleAttack(roomInfo, pending);
    }
    return sendError(playerID, "doubleAttackBadAction", "Неизвестный ответ на предложение.");
}

export async function client_battleRoll(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (!battle) return sendError(playerId, "battleNotActive", "Сейчас бой не активен.");
    return submitRoll(roomInfo, battle, playerId);
}

export async function client_battleDefenderDecision(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (!battle || battle.status !== "await_rolls" || playerId !== battle.defenderID) {
        return sendError(playerId, "battleNotYourDecision", "Сейчас вы не принимаете решение по этому бою.");
    }
    if (request.decision === "fight") return submitRoll(roomInfo, battle, playerId);
    if (battle.policeDefender) return sendError(playerId, "battlePoliceCannotRetreat", "Полиция не отступает с участка.");
    if (request.decision !== "retreat") return sendError(playerId, "battleBadDecision", "Неизвестное решение.");

    const map = mapForRoom(roomInfo);
    const options = ownedNeighbors(roomInfo, map, battle.defenderID, battle.toTerrID);
    if (!options.length) return sendError(playerId, "battleNoRetreat", "Нет своей соседней территории для отступления.");
    battle.status = "await_retreat_destination";
    battle.retreatingSide = "defender";
    battle.retreatAfterRound = battle.rounds.length;
    battle.retreatOptions = options;
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "chooseRetreatDestination");
}

export async function client_requestBattleRetreat(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (battle?.policeDefender && playerId === Number(battle.defenderID)) {
        return sendError(playerId, "battlePoliceCannotRetreat", "Полиция не отступает с участка.");
    }
    if (!battle || !["await_rolls", "rolling"].includes(battle.status)) return sendError(playerId, "battleNotActive", "Сейчас нельзя отступить из этого боя.");
    const participant = battle.isDoubleAttack && battle.attacker.participants?.find(item => Number(item.playerID) === playerId && !item.retreated);
    const side = participant ? "attacker" : playerId === battle.attackerID ? "attacker" : playerId === battle.defenderID ? "defender" : null;
    if (!side) return sendError(playerId, "battleWrongPlayer", "Вы не участвуете в этом бою.");
    if (side === "defender" && !ownedNeighbors(roomInfo, mapForRoom(roomInfo), battle.defenderID, battle.toTerrID).length) {
        return sendError(playerId, "battleNoRetreat", "Нет своей соседней территории для отступления. Придётся продолжить бой.");
    }
    if (battle.pendingRetreatRequest) {
        if (Number(battle.pendingRetreatRequest.playerID) === playerId) return;
        return sendError(playerId, "battleRetreatPending", "Другой игрок уже запросил отступление.");
    }
    battle.pendingRetreatRequest = { playerID: playerId, side, participantID: participant ? playerId : null };
    // A roll is only committed once every required player is ready. While one
    // player is waiting in await_rolls, another may still request retreat and
    // receive the confirmation immediately, even after pressing the roll button.
    if (battle.status === "await_rolls") {
        battle.status = "await_retreat_confirmation";
        battle.retreatingSide = side;
    }
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, battle.status === "rolling" ? "retreatQueued" : "retreatConfirmation");
}

export async function client_respondBattleRetreat(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    const pending = battle?.pendingRetreatRequest;
    if (!battle || battle.status !== "await_retreat_confirmation" || !pending || Number(pending.playerID) !== playerId) {
        return sendError(playerId, "battleRetreatUnavailable", "Сейчас вы не принимаете решение об отступлении.");
    }
    if (!request.accept) {
        delete battle.pendingRetreatRequest;
        battle.status = "await_rolls";
        battle.retreatingSide = null;
        battle.rollReadyPlayers = [];
        await saveActiveBattle(roomInfo, battle);
        return broadcastBattle(roomInfo, battle, "retreatDeclined");
    }
    battle.retreatAfterRound = battle.rounds.length;
    battle.pendingRetreatRequest = null;
    const retreatingPlayer = getPlayer(roomInfo, playerId);
    const retreatingBoss = pending.participantID && battle.isDoubleAttack
        ? battle.attacker.participants?.find(item => Number(item.playerID) === playerId)?.boss
        : pending.side === "attacker" ? battle.selectedBoss : battle.initialDefender.boss;
    if (retreatingBoss && retreatingPlayer) {
        retreatingPlayer.gloryPoints = Math.max(0, (Number(retreatingPlayer.gloryPoints) || 0) - 1);
        await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
        logRoom(roomInfo.id, "BOSS_RETREATED_GLORY_LOSS", { playerID: playerId, gloryPoints: retreatingPlayer.gloryPoints });
    }
    if (pending.side === "defender") {
        battle.retreatOptions = ownedNeighbors(roomInfo, mapForRoom(roomInfo), battle.defenderID, battle.toTerrID);
        if (!battle.retreatOptions.length) {
            battle.status = "await_rolls";
            battle.retreatingSide = null;
            await saveActiveBattle(roomInfo, battle);
            return sendError(playerId, "battleNoRetreat", "Нет своей соседней территории для отступления. Придётся продолжить бой.");
        }
        battle.status = "await_retreat_destination";
        battle.retreatingSide = "defender";
        await saveActiveBattle(roomInfo, battle);
        return broadcastBattle(roomInfo, battle, "chooseRetreatDestination");
    }
    const checkpoint = Number(battle.retreatAfterRound ?? battle.rounds.length);
    if (pending.participantID && battle.isDoubleAttack) {
        const alreadyRetreated = (battle.attacker.participants ?? []).some(item => item.retreated);
        if (!alreadyRetreated) {
            const attacker = sideAtRound(battle, "attacker", checkpoint);
            const participant = attacker.participants?.find(item => Number(item.playerID) === Number(pending.participantID));
            if (!participant) return sendError(playerId, "battleRetreatUnavailable", "Не удалось определить отступающий отряд.");
            participant.retreated = true;
            syncCombinedAttacker(attacker);
            battle.retreatedParticipants ??= [];
            if (!battle.retreatedParticipants.map(Number).includes(Number(pending.participantID))) {
                battle.retreatedParticipants.push(Number(pending.participantID));
            }
            if (checkpoint > 0 && battle.rounds[checkpoint - 1]) battle.rounds[checkpoint - 1].attackerAfter = structuredClone(attacker);
            else battle.initialAttacker = structuredClone(attacker);
            battle.attacker = attacker;
            battle.backshotResult = { shooterID: null, retreatingPlayerID: Number(pending.participantID),
                retreatingSide: "attacker", shoot: false, dice: [], hits: 0, losses: 0, skipped: true,
                reason: "firstDoubleAttackerRetreated" };
            return continueAfterDoubleAttackRetreat(roomInfo, battle, checkpoint);
        }
    }
    const defenderID = Number(battle.defender?.playerID ?? battle.targetOwnerBefore);
    battle.pendingBackshot = { shooterID: defenderID, retreatingSide: "attacker", retreatingPlayerID: playerId, participantID: pending.participantID };
    battle.status = "await_backshot_decision";
    battle.retreatingSide = "attacker";
    if (defenderID < 0) return resolveBattleBackshot(roomInfo, battle, defenderID, true);
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "backshotDecision");
}

async function continueAfterDoubleAttackRetreat(roomInfo, battle, checkpoint) {
    const stillFighting = battle.attacker.participants?.filter(item => !item.retreated
        && (Number(item.bandits) + (item.generals?.length ?? 0) + Number(item.boss)) > 0) ?? [];
    if (stillFighting.length) {
        if (!stillFighting.some(item => Number(item.playerID) === Number(battle.nextAttackerRollerID))) {
            battle.nextAttackerRollerID = Number(stillFighting[0].playerID);
        }
        battle.pendingBackshot = null;
        battle.status = "await_rolls";
        battle.retreatingSide = null;
        battle.rollReadyPlayers = [];
        await saveActiveBattle(roomInfo, battle);
        return broadcastBattle(roomInfo, battle, "backshotResolved");
    }
    battle.status = "resolving_retreat";
    return finishBattle(roomInfo, battle, { retreatSide: "attacker", afterRound: checkpoint });
}

export async function client_respondBattleBackshot(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    const pending = battle?.pendingBackshot;
    const policeBackshot = battle && pending && pending.retreatingSide === "attacker"
        && Number(battle.targetOwnerBefore) < 0;
    if (!battle || battle.status !== "await_backshot_decision" || !pending
        || (!policeBackshot && Number(pending.shooterID) !== playerId)) {
        return sendError(playerId, "battleBackshotUnavailable", "Сейчас вы не принимаете решение о выстреле в спину.");
    }
    if (policeBackshot) {
        const policeID = Number(battle.targetOwnerBefore);
        return resolveBattleBackshot(roomInfo, battle, policeID, true);
    }
    return resolveBattleBackshot(roomInfo, battle, playerId, Boolean(request.shoot));
}

async function resolveBattleBackshot(roomInfo, battle, shooterID, shoot) {
    const pending = battle.pendingBackshot;
    const checkpoint = Number(battle.retreatAfterRound ?? battle.rounds.length);
    const sideAtCheckpoint = sideName => checkpoint === 0
        ? structuredClone(battle[sideName === "attacker" ? "initialAttacker" : "initialDefender"])
        : structuredClone(battle.rounds[checkpoint - 1]?.[sideName === "attacker" ? "attackerAfter" : "defenderAfter"] ?? battle[sideName]);
    const shooterSide = sideAtCheckpoint(pending.retreatingSide === "attacker" ? "defender" : "attacker");
    let diceCount = Math.min(5, (shooterSide.bandits > 0 ? (shooterSide.bandits <= 5 ? 1 : shooterSide.bandits <= 10 ? 2 : shooterSide.bandits <= 20 ? 3 : 4) : 0)
        + Number(shooterSide.bossCount ?? Boolean(shooterSide.boss)) + (shooterSide.generals?.length ?? 0));
    const dice = shoot && diceCount > 0 ? Array.from({ length: diceCount }, () => Math.floor(Math.random() * 6) + 1) : [];
    const hits = dice.filter(value => value >= 4).length;
    const retreatSide = sideAtCheckpoint(pending.retreatingSide);
    let remainingHits = hits;
    if (pending.participantID && battle.isDoubleAttack) {
        const participant = retreatSide.participants?.find(item => Number(item.playerID) === Number(pending.participantID));
        if (participant) { const loss = Math.min(participant.bandits, remainingHits); participant.bandits -= loss; remainingHits -= loss; participant.retreated = true; }
        syncCombinedAttacker(retreatSide);
        battle.attacker = retreatSide;
    } else {
        const lost = Math.min(Number(retreatSide.bandits) || 0, remainingHits);
        retreatSide.bandits -= lost;
        remainingHits -= lost;
        if (pending.retreatingSide === "attacker") battle.attacker = retreatSide;
        else battle.defender = retreatSide;
    }
    if (checkpoint > 0 && battle.rounds[checkpoint - 1]) {
        battle.rounds[checkpoint - 1][pending.retreatingSide === "attacker" ? "attackerAfter" : "defenderAfter"] = structuredClone(retreatSide);
    } else if (pending.retreatingSide === "attacker") {
        battle.initialAttacker = structuredClone(retreatSide);
    } else {
        battle.initialDefender = structuredClone(retreatSide);
    }
    battle.backshotResult = { shooterID, retreatingPlayerID: Number(pending.retreatingPlayerID),
        retreatingSide: pending.retreatingSide, shoot, dice, hits, losses: hits - remainingHits };
    battle.pendingBackshot = null;
    if (pending.participantID && battle.isDoubleAttack) {
        battle.retreatedParticipants ??= [];
        if (!battle.retreatedParticipants.map(Number).includes(Number(pending.participantID))) {
            battle.retreatedParticipants.push(Number(pending.participantID));
        }
        return continueAfterDoubleAttackRetreat(roomInfo, battle, checkpoint);
    }
    if (pending.retreatingSide === "defender") {
        if (!shoot && checkpoint === 0 && Number(battle.targetOwnerBefore) > 0) {
            suppressPeacefulRetreatPoliceEscalation(roomInfo);
        }
        return finishBattle(roomInfo, battle, { retreatSide: "defender", afterRound: checkpoint, destination: battle.retreatDestination });
    }
    return finishBattle(roomInfo, battle, { retreatSide: "attacker", afterRound: checkpoint });
}

export async function client_chooseBattleRetreat(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    if (!battle || battle.status !== "await_retreat_destination" || battle.retreatingSide !== "defender"
        || playerId !== battle.defenderID || !battle.retreatOptions.includes(numericId(request.territoryID))) {
        return sendError(playerId, "battleBadRetreatDestination", "Выберите доступную свою соседнюю территорию.");
    }
    battle.retreatDestination = numericId(request.territoryID);
    battle.pendingBackshot = { shooterID: Number(battle.attackerID), retreatingSide: "defender", retreatingPlayerID: playerId };
    battle.status = "await_backshot_decision";
    await saveActiveBattle(roomInfo, battle);
    await broadcastBattle(roomInfo, battle, "backshotDecision");
}

function sideAtRound(battle, side, afterRound) {
    if (afterRound === 0) return structuredClone(battle[side === "attacker" ? "initialAttacker" : "initialDefender"]);
    const round = battle.rounds[afterRound - 1];
    return structuredClone(round[side === "attacker" ? "attackerAfter" : "defenderAfter"]);
}

function removeLostGenerals(player, originalIndexes, lostIndexes, destination = null) {
    const lost = new Set(lostIndexes);
    let newIndex = 0;
    player.generals = player.generals.filter((general, oldIndex) => {
        if (lost.has(oldIndex)) return false;
        if (originalIndexes.includes(oldIndex) && destination !== null) general.pos = destination;
        newIndex += 1;
        return true;
    });
}

function currentGeneralIndex(originalIndex, lostIndexes) {
    return originalIndex - lostIndexes.filter(index => index < originalIndex).length;
}

function territoryHasPlayerUnit(roomInfo, player, territoryId) {
    const territory = getTerritory(roomInfo, territoryId);
    return Boolean(territory && numericId(territory.owner) === numericId(player.id));
}

function bossRetreatOptions(roomInfo, map, playerId, origin, maxSteps = 2) {
    const visited = new Set([numericId(origin)]);
    let frontier = [numericId(origin)];
    const results = [];
    for (let step = 1; step <= maxSteps; step += 1) {
        const next = [];
        for (const current of frontier) {
            for (const neighborId of neighbors(map, current)) {
                const id = numericId(neighborId);
                if (visited.has(id) || !territoryHasPlayerUnit(roomInfo, getPlayer(roomInfo, playerId), id)) continue;
                visited.add(id);
                next.push(id);
                results.push(id);
            }
        }
        frontier = next;
    }
    return results;
}

function promoteOrEliminate(roomInfo, player, territoriesState) {
    if (!Number.isFinite(Number(player.life)) || Number(player.life) > 0) return;
    // Boss death without a successor permanently eliminates the player.
    // Generals, bandits and prisoners do not transfer to another owner.
    for (const territory of territoriesState) {
        if (numericId(territory.owner) === numericId(player.id)) {
            territory.owner = 0;
            territory.bandits = 0;
            territory.activeBandits = 0;
        }
    }
    player.eliminated = true;
    player.generals = [];
    player.prisoners = [];
    player.boss = { pos: null, active: false };
}

async function finishBattle(roomInfo, battle, resolution) {
    if (battle.status === "complete") return;
    if (battle.isDoubleAttack) return finishDoubleBattle(roomInfo, battle, resolution);
    const territoriesState = structuredClone(roomInfo.territoriesState);
    const playersState = structuredClone(roomInfo.playersState);
    const source = getTerritory({ territoriesState }, battle.fromTerrID);
    const target = getTerritory({ territoriesState }, battle.toTerrID);
    const targetOwnerBeforeBattle = numericId(target.owner);
    const attackerPlayer = getPlayer({ playersState }, battle.attackerID);
    const defenderPlayer = battle.defenderID ? getPlayer({ playersState }, battle.defenderID) : null;
    const checkpoint = resolution.retreatSide
        ? Number(resolution.afterRound)
        : battle.rounds.length;
    const attacker = resolution.captureEmpty
        ? structuredClone(battle.initialAttacker)
        : sideAtRound(battle, "attacker", checkpoint);
    const defender = resolution.captureEmpty
        ? structuredClone(battle.initialDefender)
        : sideAtRound(battle, "defender", checkpoint);

    const sourceBanditsRemaining = Math.max(0, (Number(source.bandits) || 0) - battle.selectedBandits);
    source.bandits = sourceBanditsRemaining;
    source.activeBandits = source.bandits;
    const selectedGeneralIndexes = battle.selectedGeneralIndexes
        ?? (battle.selectedGeneralIndex === null || battle.selectedGeneralIndex === undefined ? [] : [battle.selectedGeneralIndex]);
    const lostAttackerGenerals = battle.initialAttacker.generals.filter(index => !attacker.generals.includes(index));
    const lostDefenderGenerals = battle.initialDefender.generals.filter(index => !defender.generals.includes(index));
    removeLostGenerals(attackerPlayer, battle.initialAttacker.generals, lostAttackerGenerals);
    if (defenderPlayer) removeLostGenerals(defenderPlayer, battle.initialDefender.generals, lostDefenderGenerals);
    const moveAttackerGenerals = destination => {
        for (const generalIndex of selectedGeneralIndexes) {
            if (!attacker.generals.includes(generalIndex)) continue;
            const mapped = currentGeneralIndex(generalIndex, lostAttackerGenerals);
            if (mapped >= 0 && attackerPlayer.generals[mapped]) attackerPlayer.generals[mapped].pos = destination;
        }
    };

    if (battle.selectedBoss) attackerPlayer.life = attacker.bossLife;
    if (defenderPlayer && battle.initialDefender.boss) defenderPlayer.life = defender.bossLife;
    const retreatingSide = resolution.retreatSide;
    let winner = resolution.winner ?? battle.winner;
    if (retreatingSide === "attacker") winner = "defender";
    if (retreatingSide === "defender") winner = "attacker";
    if (resolution.captureEmpty) winner = "attacker";

    if (retreatingSide === "attacker") {
        target.bandits = defender.bandits;
        target.activeBandits = defender.bandits;
        source.bandits += attacker.bandits;
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.fromTerrID;
    } else if (retreatingSide === "defender") {
        const destination = getTerritory({ territoriesState }, resolution.destination);
        destination.bandits = (Number(destination.bandits) || 0) + defender.bandits;
        destination.activeBandits = (Number(destination.activeBandits) || 0) + defender.bandits;
        for (const generalIndex of defender.generals) {
            const mappedIndex = currentGeneralIndex(generalIndex, lostDefenderGenerals);
            if (mappedIndex >= 0 && defenderPlayer.generals[mappedIndex]) defenderPlayer.generals[mappedIndex].pos = resolution.destination;
        }
        if (defender.boss && defenderPlayer.boss) defenderPlayer.boss.pos = resolution.destination;
        target.owner = battle.attackerID;
        target.bandits = attacker.bandits;
        target.activeBandits = attacker.bandits;
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.toTerrID;
        moveAttackerGenerals(battle.toTerrID);
    } else if (winner === "attacker") {
        target.owner = battle.attackerID;
        target.bandits = attacker.bandits;
        target.activeBandits = attacker.bandits;
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.toTerrID;
        moveAttackerGenerals(battle.toTerrID);
        if (defenderPlayer) {
            target.bandits = attacker.bandits;
            target.activeBandits = attacker.bandits;
        }
    } else if (winner === "defender" || winner === "stalemate") {
        winner = "defender";
        target.bandits = defender.bandits;
        target.activeBandits = defender.bandits;
        source.bandits += attacker.bandits;
        moveAttackerGenerals(battle.fromTerrID);
        if (battle.selectedBoss && attacker.boss && attackerPlayer.boss) attackerPlayer.boss.pos = battle.fromTerrID;
    } else if (targetOwnerBeforeBattle === -1 || targetOwnerBeforeBattle === -2) {
        winner = "defender";
        source.bandits += attacker.bandits;
        moveAttackerGenerals(battle.fromTerrID);
        if (battle.selectedBoss && attacker.boss && attackerPlayer.boss) attackerPlayer.boss.pos = battle.fromTerrID;
    } else {
        target.owner = 0;
        target.bandits = 0;
        target.activeBandits = 0;
    }

    if ((targetOwnerBeforeBattle === -1 || targetOwnerBeforeBattle === -2) && winner !== "attacker") {
        const garrison = configuredPoliceGarrison(roomInfo, targetOwnerBeforeBattle);
        target.owner = targetOwnerBeforeBattle;
        target.bandits = garrison;
        target.activeBandits = garrison;
    } else if (targetOwnerBeforeBattle === -1 || targetOwnerBeforeBattle === -2) {
        target.owner = battle.attackerID;
        target.bandits = attacker.bandits;
        target.activeBandits = attacker.bandits;
    }

    if (retreatingSide === "attacker") {
        moveAttackerGenerals(battle.fromTerrID);
        if (battle.selectedBoss && attackerPlayer.boss && attacker.bossLife > 0) attackerPlayer.boss.pos = battle.fromTerrID;
    }
    source.activeBandits = source.bandits;

    if (targetOwnerBeforeBattle === -2 && winner === "attacker") {
        resolveCapturedDepartment(roomInfo, territoriesState, playersState, target.id, attackerPlayer.id);
    }

    promoteOrEliminate({ territoriesState }, attackerPlayer, territoriesState);
    if (defenderPlayer) promoteOrEliminate({ territoriesState }, defenderPlayer, territoriesState);
    if (battle.abandonTerritory && source.bandits === 0
        && !attackerPlayer.generals.some(general => Number(general.pos) === Number(battle.fromTerrID))
        && Number(attackerPlayer.boss?.pos) !== Number(battle.fromTerrID)) {
        source.owner = 0;
        source.activeBandits = 0;
    }

    const pendingBossRetreat = [];
    for (const [sideName, side, player] of [["attacker", attacker, attackerPlayer], ["defender", defender, defenderPlayer]]) {
        if (!player || !side.bossWounded || side.bossLife <= 0) continue;
        const origin = sideName === "attacker"
            ? (winner === "attacker" ? battle.toTerrID : battle.fromTerrID)
            : battle.toTerrID;
        const battleRoomState = { ...roomInfo, territoriesState, playersState };
        const options = bossRetreatOptions(battleRoomState, mapForRoom(roomInfo), player.id, origin, 2);
        if (options.length) pendingBossRetreat.push({ playerID: player.id, side: sideName, origin, options });
        else {
            player.life = 0;
            promoteOrEliminate({ territoriesState }, player, territoriesState);
        }
    }

    const gloryAwards = [];
    const gloryRoom = { ...roomInfo, playersState, gameState: roomInfo.gameState };
    if (winner === "attacker" && targetOwnerBeforeBattle === -1) {
        const award = awardGlory(gloryRoom, attackerPlayer.id, Number(roomInfo.gameSettings?.policeStationGlory ?? 2), "policeStationCaptured");
        if (award) gloryAwards.push(award);
    } else if (winner === "attacker" && targetOwnerBeforeBattle === -2) {
        const award = awardGlory(gloryRoom, attackerPlayer.id, Number(roomInfo.gameSettings?.policeDepartmentGlory ?? 3), "policeDepartmentCaptured");
        if (award) gloryAwards.push(award);
    }

    const scoredRounds = battle.rounds.slice(0, checkpoint);
    for (const round of scoredRounds) {
        if (round.defenderLosses?.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, attackerPlayer.id,
                1 + (round.defenderLosses.bossKilled ? 1 : 0), round.defenderLosses.bossKilled ? "bossKilled" : "bossDamaged");
            if (award) gloryAwards.push(award);
        }
        if (round.attackerLosses?.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, defenderPlayer.id,
                1 + (round.attackerLosses.bossKilled ? 1 : 0), round.attackerLosses.bossKilled ? "bossKilled" : "bossDamaged");
            if (award) gloryAwards.push(award);
        }
    }
    if (winner === "defender" && defenderPlayer) {
        const defenderStart = battle.initialDefender.bandits + battle.initialDefender.generals.length + Number(battle.initialDefender.boss);
        const attackerStart = battle.initialAttacker.bandits + battle.initialAttacker.generals.length + Number(battle.initialAttacker.boss);
        if (defenderStart < attackerStart) {
            const award = awardGlory(gloryRoom, defenderPlayer.id, 1, "defendedInMinority");
            if (award) gloryAwards.push(award);
        }
    }

    const stage = pendingBossRetreat.length ? "await_boss_retreat" : "complete";
    const completedBattle = {
        ...battle,
        rounds: resolution.retreatSide ? battle.rounds.slice(0, checkpoint) : battle.rounds,
        status: stage,
        winner,
        appliedAfterRound: checkpoint,
        retreatingSide: retreatingSide ?? null,
        pendingBossRetreat,
        gloryAwards,
        finalAttacker: attacker,
        finalDefender: defender
    };
    await saveActiveBattle(roomInfo, stage === "complete" ? null : completedBattle);

    const saved = await persistAndBroadcast(roomInfo, completedBattle,
        pendingBossRetreat.length ? "bossRetreatChoices" : "battleComplete", territoriesState, playersState);
    logBattleResult(roomInfo, battle, completedBattle, saved);
    if (saved && roomInfo.questState) {
        await recordBattleQuestEvidence(roomInfo, battle, completedBattle);
    }
    if (saved && stage === "complete" && !roomInfo.gameState.gloryWinner) await advanceRoomPhase(roomInfo, "attack");
    if (saved && pendingBossRetreat.length) {
        // State is saved first; the wounded Boss owner then chooses a reachable territory.
    }
}

async function finishDoubleBattle(roomInfo, battle, resolution) {
    const territoriesState = structuredClone(roomInfo.territoriesState);
    const playersState = structuredClone(roomInfo.playersState);
    const getT = id => territoriesState.find(item => numericId(item.id) === numericId(id));
    const getP = id => playersState.find(item => numericId(item.id) === numericId(id));
    const target = getT(battle.toTerrID);
    const checkpoint = Number(resolution.afterRound ?? battle.rounds.length);
    const roundState = checkpoint === battle.rounds.length
        ? structuredClone(battle.attacker)
        : checkpoint === 0 ? battle.initialAttacker : battle.rounds[checkpoint - 1]?.attackerAfter ?? battle.attacker;
    const participants = structuredClone(roundState.participants ?? battle.attacker.participants);
    const initial = battle.initialAttacker.participants ?? [];
    const outcome = resolution.retreatSide === "defender" ? "attacker" : resolution.retreatSide === "attacker" ? "defender" : (resolution.winner ?? battle.winner);
    const attackerWon = Boolean(resolution.captureEmpty || resolution.retreatSide === "defender" || outcome === "attacker");
    const draw = outcome === "draw";
    const defender = resolution.captureEmpty ? structuredClone(battle.initialDefender)
        : checkpoint === 0 ? structuredClone(battle.initialDefender)
            : structuredClone(battle.rounds[checkpoint - 1]?.defenderAfter ?? battle.defender);
    const lostDefenderGenerals = battle.initialDefender.generals.filter(index => !defender.generals.includes(index));
    const defenderPlayer = battle.defenderID ? getP(battle.defenderID) : null;
    if (defenderPlayer) removeLostGenerals(defenderPlayer, battle.initialDefender.generals, lostDefenderGenerals);
    if (defenderPlayer && battle.initialDefender.boss) defenderPlayer.life = defender.bossLife;
    if (resolution.retreatSide === "defender") {
        const dest = getT(resolution.destination);
        if (dest) {
            dest.bandits = (Number(dest.bandits) || 0) + defender.bandits;
            dest.activeBandits = dest.bandits;
            for (const idx of defender.generals) { const mapped = currentGeneralIndex(idx, lostDefenderGenerals); if (defenderPlayer.generals[mapped]) defenderPlayer.generals[mapped].pos = dest.id; }
            if (defender.boss && defenderPlayer.boss) defenderPlayer.boss.pos = dest.id;
        }
        target.bandits = 0; target.activeBandits = 0;
    } else {
        target.bandits = defender.bandits; target.activeBandits = defender.bandits;
    }
    const pendingBossRetreat = [];
    for (let i = 0; i < participants.length; i += 1) {
        const pstate = participants[i], initialPart = initial.find(item => Number(item.playerID) === Number(pstate.playerID));
        const player = getP(pstate.playerID), source = getT(pstate.territoryID);
        if (!player || !source || !initialPart) continue;
        source.bandits = Math.max(0, (Number(source.bandits) || 0) - Number(initialPart.bandits));
        const lostGens = initialPart.generals.filter(idx => !pstate.generals.includes(idx));
        removeLostGenerals(player, initialPart.generals, lostGens);
        if (initialPart.boss) player.life = pstate.bossLife;
        const isOrganizer = Number(pstate.playerID) === Number(battle.attackerID);
        const goesToTarget = attackerWon && isOrganizer && !pstate.retreated;
        const destination = goesToTarget ? target.id : source.id;
        const dest = getT(destination);
        if (dest) {
            dest.bandits = (Number(dest.bandits) || 0) + pstate.bandits;
            dest.activeBandits = dest.bandits;
        }
        for (const idx of pstate.generals) {
            const mapped = currentGeneralIndex(idx, lostGens);
            if (mapped >= 0 && player.generals[mapped]) player.generals[mapped].pos = destination;
        }
        if ((pstate.boss || pstate.bossWounded) && player.boss) {
            player.boss.pos = destination;
            if (pstate.bossWounded && pstate.bossLife > 0) {
                const options = bossRetreatOptions({ ...roomInfo, territoriesState, playersState }, mapForRoom(roomInfo), player.id, destination, 2);
                if (options.length) pendingBossRetreat.push({ playerID: player.id, side: isOrganizer ? "attacker" : "ally", origin: destination, options });
                else { player.life = 0; promoteOrEliminate({ territoriesState }, player, territoriesState); }
            }
        }
        source.activeBandits = source.bandits;
    }
    for (const participant of participants) {
        const player = getP(participant.playerID);
        if (player) promoteOrEliminate({ territoriesState }, player, territoriesState);
    }
    if (defenderPlayer) promoteOrEliminate({ territoriesState }, defenderPlayer, territoriesState);
    if (draw && Number(battle.targetOwnerBefore) < 0) {
        target.owner = Number(battle.targetOwnerBefore);
        target.bandits = configuredPoliceGarrison(roomInfo, battle.targetOwnerBefore);
        target.activeBandits = target.bandits;
    } else if (draw) { target.owner = 0; target.bandits = 0; target.activeBandits = 0; }
    else if (attackerWon) target.owner = Number(battle.attackerID);
    if ((Number(battle.targetOwnerBefore) === -1 || Number(battle.targetOwnerBefore) === -2) && !attackerWon) {
        const garrison = configuredPoliceGarrison(roomInfo, battle.targetOwnerBefore);
        target.owner = Number(battle.targetOwnerBefore);
        target.bandits = garrison;
        target.activeBandits = garrison;
    }
    if (defenderPlayer && defender.bossWounded && defender.bossLife > 0) {
        const options = bossRetreatOptions({ ...roomInfo, territoriesState, playersState }, mapForRoom(roomInfo), defenderPlayer.id, battle.toTerrID, 2);
        if (options.length) pendingBossRetreat.push({ playerID: defenderPlayer.id, side: "defender", origin: battle.toTerrID, options });
        else { defenderPlayer.life = 0; promoteOrEliminate({ territoriesState }, defenderPlayer, territoriesState); }
    }
    if (Number(battle.targetOwnerBefore) === -2 && attackerWon) {
        resolveCapturedDepartment(roomInfo, territoriesState, playersState, target.id, battle.attackerID);
    }
    const gloryAwards = [];
    const gloryRoom = { ...roomInfo, playersState, gameState: roomInfo.gameState };
    if (attackerWon && Number(battle.targetOwnerBefore) === -1) {
        const award = awardGlory(gloryRoom, battle.attackerID, Number(roomInfo.gameSettings?.policeStationGlory ?? 2), "policeStationCaptured"); if (award) gloryAwards.push(award);
    } else if (attackerWon && Number(battle.targetOwnerBefore) === -2) {
        const award = awardGlory(gloryRoom, battle.attackerID, Number(roomInfo.gameSettings?.policeDepartmentGlory ?? 3), "policeDepartmentCaptured"); if (award) gloryAwards.push(award);
    }
    const policeCaptureAward = gloryAwards.find(award => Number(award.playerID) === Number(battle.attackerID)
        && ["policeStationCaptured", "policeDepartmentCaptured"].includes(award.reason));
    if (battle.isDoubleAttack && attackerWon && policeCaptureAward) {
        const helperID = (battle.coAttackerIDs ?? []).map(Number).find(id => id !== Number(battle.attackerID));
        if (helperID) {
            battle.glorySharePending = { organizerID: Number(battle.attackerID), helperID,
                amount: policeCaptureAward.amount, reason: policeCaptureAward.reason };
            roomInfo.gameState.pendingDoubleAttackGlory = { battleID: battle.id, ...battle.glorySharePending };
        }
    }
    for (const round of battle.rounds.slice(0, checkpoint)) {
        for (const loss of round.attackerLosses?.byPlayer ?? []) if (loss.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, defenderPlayer.id, 1 + Number(loss.bossKilled), loss.bossKilled ? "bossKilled" : "bossDamaged"); if (award) gloryAwards.push(award);
        }
        if (round.defenderLosses?.boss && defenderPlayer) {
            const award = awardGlory(gloryRoom, battle.attackerID, 1 + Number(round.defenderLosses.bossKilled), round.defenderLosses.bossKilled ? "bossKilled" : "bossDamaged"); if (award) gloryAwards.push(award);
        }
    }
    if (!attackerWon && !draw && defenderPlayer) {
        const defendersStart = battle.initialDefender.bandits + battle.initialDefender.generals.length + Number(battle.initialDefender.boss);
        const attackersStart = initial.reduce((sum, participant) => sum + participant.bandits + participant.generals.length + Number(participant.boss), 0);
        if (defendersStart < attackersStart) { const award = awardGlory(gloryRoom, defenderPlayer.id, 1, "defendedInMinority"); if (award) gloryAwards.push(award); }
    }
    const completed = { ...battle, rounds: battle.rounds.slice(0, checkpoint), status: pendingBossRetreat.length ? "await_boss_retreat" : "complete",
        winner: draw ? "draw" : attackerWon ? "attacker" : "defender", appliedAfterRound: checkpoint,
        retreatingSide: resolution.retreatSide ?? null, pendingBossRetreat, gloryAwards, finalAttacker: roundState, finalDefender: defender };
    await saveActiveBattle(roomInfo, completed.status === "complete" ? null : completed);
    const saved = await persistAndBroadcast(roomInfo, completed, pendingBossRetreat.length ? "bossRetreatChoices" : "battleComplete", territoriesState, playersState);
    logBattleResult(roomInfo, battle, completed, saved);
    if (saved && roomInfo.questState) {
        await recordBattleQuestEvidence(roomInfo, battle, completed);
    }
    if (saved && completed.status === "complete" && !roomInfo.gameState.gloryWinner) await advanceRoomPhase(roomInfo, "attack");
}

async function recordBattleQuestEvidence(roomInfo, battle, completed) {
    const target = roomInfo.territoriesState.find(item => Number(item.id) === Number(battle.toTerrID));
    const originalOwnerID = Number(battle.targetOwnerBefore);
    const policeTarget = originalOwnerID < 0;
    const targetWasPlayer = (roomInfo.playersState ?? []).some(player => Number(player.id) === originalOwnerID);
    const freeTarget = !policeTarget && !targetWasPlayer;
    const attackerParticipants = battle.isDoubleAttack
        ? (battle.initialAttacker?.participants ?? [])
        : [{ playerID: Number(battle.attackerID), bandits: Number(battle.initialAttacker?.bandits) || 0,
            generals: battle.initialAttacker?.generals ?? [], boss: battle.initialAttacker?.boss }];
    const defenderPlayerID = Number(battle.defenderID);
    const playerIDs = [...attackerParticipants.map(item => Number(item.playerID)),
        ...(defenderPlayerID > 0 ? [defenderPlayerID] : [])];
    const allDefenderBanditsLost = (completed.rounds ?? []).reduce((sum, round) => sum + (Number(round.defenderLosses?.bandits) || 0), 0);
    const allAttackerBanditsLost = (completed.rounds ?? []).reduce((sum, round) => sum + (Number(round.attackerLosses?.bandits) || 0), 0);
    const attackerKillsByPlayer = new Map(attackerParticipants.map(item => [Number(item.playerID), 0]));
    for (const round of completed.rounds ?? []) {
        const rollerID = battle.isDoubleAttack ? Number(round.attackerRollerID) : Number(battle.attackerID);
        if (attackerKillsByPlayer.has(rollerID)) attackerKillsByPlayer.set(rollerID,
            attackerKillsByPlayer.get(rollerID) + (Number(round.defenderLosses?.bandits) || 0));
    }
    const attackerWon = completed.winner === "attacker";
    const defenderWon = completed.winner === "defender";
    const oldOwner = originalOwnerID;
    const region = roomInfo.territoriesState.filter(item => Number(item.region) === Number(target?.region));
    const oldOwnerHadMonopoly = oldOwner > 0 && region.length > 0 && region.every(item =>
        (Number(item.id) === Number(battle.toTerrID) ? oldOwner : Number(item.owner)) === oldOwner);
    const ownerAfterCaptureHasMonopoly = attackerWon && region.every(item => Number(item.id) === Number(target?.id) || Number(item.owner) === Number(battle.attackerID));
    const attackerRecaptured = Boolean(attackerWon && roomInfo.questState.recaptureWindows?.some(item =>
        Number(item.playerID) === Number(battle.attackerID) && Number(item.territoryID) === Number(battle.toTerrID)));
    if (attackerWon) await noteTerritoryCapture(roomInfo, battle.toTerrID, oldOwner, battle.attackerID, attackerRecaptured);
    const source = roomInfo.territoriesState.find(item => Number(item.id) === Number(battle.fromTerrID));
    const abandonedTerritory = Boolean(battle.abandonTerritory && source && Number(source.owner) !== Number(battle.attackerID));
    for (const playerID of playerIDs) {
        const participant = attackerParticipants.find(item => Number(item.playerID) === Number(playerID));
        const isAttacker = Boolean(participant);
        const playerBandits = isAttacker ? Number(participant.bandits) || 0 : Number(battle.initialDefender?.bandits) || 0;
        const playerBanditsLost = (completed.rounds ?? []).reduce((sum, round) => {
            if (!isAttacker) return sum + (Number(round.defenderLosses?.bandits) || 0);
            const individual = round.attackerLosses?.byPlayer?.find(item => Number(item.playerID) === Number(playerID));
            return sum + (Number(individual?.bandits) || (!battle.isDoubleAttack && Number(playerID) === Number(battle.attackerID)
                ? Number(round.attackerLosses?.bandits) || 0 : 0));
        }, 0);
        const retreated = isAttacker
            ? (completed.retreatingSide === "attacker" || Boolean(completed.retreatedParticipants?.map(Number).includes(Number(playerID)))
                || Boolean(completed.finalAttacker?.participants?.find(item => Number(item.playerID) === Number(playerID))?.retreated))
            : completed.retreatingSide === "defender";
        const success = isAttacker ? attackerWon : defenderWon;
        const captureCredit = isAttacker && attackerWon;
        const recaptured = captureCredit && attackerRecaptured;
        const targetOwner = policeTarget ? "police" : freeTarget ? "other"
            : Number(playerID) === oldOwner ? "self" : "opponent";
        const facts = { phase: "attack", playerID, side: isAttacker ? "attacker" : "defender", success,
            player: targetWasPlayer, ...(policeTarget ? { policeTarget: true } : {}),
            ...(freeTarget ? { freeTarget: true } : {}),
            captureCredit,
            territory: Number(battle.toTerrID) % 10, targetOwner,
            enemyBandits: isAttacker ? Number(battle.initialDefender?.bandits) || 0
                : attackerParticipants.reduce((sum, item) => sum + (Number(item.bandits) || 0), 0),
            enemyBanditsLost: isAttacker ? Number(attackerKillsByPlayer.get(Number(playerID))) || 0 : allAttackerBanditsLost,
            playerBandits, playerBanditsLost,
            monopoly: !captureCredit ? "none" : oldOwnerHadMonopoly ? "breakOpponent" : ownerAfterCaptureHasMonopoly ? "gain" : "none",
            recapturedTerritory: recaptured, retreated, leftTerritory: retreated || abandonedTerritory,
            abandonedTerritory: isAttacker && abandonedTerritory,
            ...(battle.isDoubleAttack && isAttacker && Number(playerID) !== Number(battle.attackerID) ? { doubleAttack: "accept" } : {}) };
        await sendQuestEvidence(roomInfo, facts);
    }
}

export async function client_chooseBossRetreat(socket, request) {
    const playerId = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const battle = roomInfo && activeBattles.get(numericId(roomInfo.id));
    const pending = battle?.pendingBossRetreat?.find(item => numericId(item.playerID) === playerId);
    if (!battle || battle.status !== "await_boss_retreat" || !pending
        || !pending.options.includes(numericId(request.territoryID))) {
        return sendError(playerId, "battleBadBossRetreat", "Выберите доступную территорию для Босса.");
    }
    const player = getPlayer(roomInfo, playerId);
    player.boss.pos = numericId(request.territoryID);
    battle.pendingBossRetreat = battle.pendingBossRetreat.filter(item => numericId(item.playerID) !== playerId);
    if (!battle.pendingBossRetreat.length) {
        battle.status = "complete";
        await saveActiveBattle(roomInfo, null);
    }
    await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    await broadcastBattle(roomInfo, battle, battle.status === "complete" ? "battleComplete" : "bossRetreatChoices");
    if (battle.status === "complete" && !roomInfo.gameState.gloryWinner) await advanceRoomPhase(roomInfo, "attack");
}

export async function client_chooseDoubleAttackGlory(socket, request = {}) {
    const playerID = Number(getPlayerId(socket));
    const roomInfo = roomsDB.get(numericId(request.roomID));
    const pending = roomInfo?.gameState?.pendingDoubleAttackGlory;
    if (!roomInfo || !pending || Number(pending.organizerID) !== playerID
        || String(pending.battleID) !== String(request.battleID)) {
        return sendError(playerID, "doubleAttackGloryUnavailable", "Выбор славы для этой атаки уже недоступен.");
    }
    const organizer = getPlayer(roomInfo, playerID);
    const helper = getPlayer(roomInfo, pending.helperID);
    if (!organizer || !helper) return sendError(playerID, "doubleAttackGloryUnavailable", "Игрок атаки не найден.");
    const share = Boolean(request.share);
    if (share) {
        if ((Number(organizer.gloryPoints) || 0) < 1) return sendError(playerID, "doubleAttackGloryUnavailable", "Невозможно передать очко славы.");
        organizer.gloryPoints = (Number(organizer.gloryPoints) || 0) - 1;
        helper.gloryPoints = (Number(helper.gloryPoints) || 0) + 1;
    }
    delete roomInfo.gameState.pendingDoubleAttackGlory;
    const savedPlayers = await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    const savedGameState = await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
    if (!savedPlayers || !savedGameState) {
        sendError(playerID, "doubleAttackGlorySaveFailed", "Не удалось сохранить решение о славе.");
        return;
    }
    await sendALL_roomUPD("gloryShare", {
        roomID: roomInfo.id, battleID: pending.battleID, share,
        organizerID: playerID, helperID: Number(helper.id),
        organizerGlory: Number(organizer.gloryPoints) || 0,
        helperGlory: Number(helper.gloryPoints) || 0
    });
}

