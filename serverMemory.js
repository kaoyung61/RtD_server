// serverMemory.js

// import {players, rooms, maps, playerSockets, socketPlayers} from "./serverMemory.js";
// import {readMemoryValue, updateMemoryValue} from "./serverMemory.js";

import { AsyncLocalStorage } from "node:async_hooks";
import { writeDatabaseObject, writeDatabaseValue, readDatabaseTable } from "./serverDatabase.js";
import { DEFAULT_GLORY_TO_WIN } from "./gameLogic/gameConstants.js";

export const playerSockets = new Map(); // playerId -> socket
export const socketPlayers = new Map(); // socket -> playerId

export const playersDB = new Map();
export const roomsDB = new Map();
export const mapsDB = new Map();
// Battles stay in memory while players respond to their battle prompts.
export const activeBattles = new Map(); // roomID -> battle
const roomStateLockQueues = new Map();
const roomStateLockContext = new AsyncLocalStorage();

export async function withRoomStateLock(roomID, action) {
    const key = Number(roomID);
    const heldLocks = roomStateLockContext.getStore();
    if (heldLocks?.has(key)) return action();
    const previous = roomStateLockQueues.get(key) ?? Promise.resolve();
    let release;
    const current = new Promise(resolve => { release = resolve; });
    const chain = previous.then(() => current);
    roomStateLockQueues.set(key, chain);
    await previous;
    try {
        const nestedLocks = new Set(heldLocks ?? []);
        nestedLocks.add(key);
        return await roomStateLockContext.run(nestedLocks, action);
    }
    finally {
        release();
        if (roomStateLockQueues.get(key) === chain) roomStateLockQueues.delete(key);
    }
}

export function publicBattleState(battle) {
    if (!battle) return null;
    const { id, roomID, attackerID, defenderID, fromTerrID, toTerrID, status, winner, isDoubleAttack,
        nextAttackerRollerID, attacker, defender,
        policeDefender, defenderCanRetreat, retreatOptions, retreatingSide, pendingBossRetreat, gloryAwards, glorySharePending,
        pendingRetreatRequest, pendingBackshot, backshotResult,
        rollReadyPlayers, rounds } = battle;
    const summarizeLosses = side => {
        const summary = { bandits: 0, generals: 0, boss: false, byPlayer: [] };
        const byPlayer = new Map();
        for (const round of rounds ?? []) {
            const losses = side === "attacker" ? round.attackerLosses : round.defenderLosses;
            summary.bandits += Number(losses?.bandits) || 0;
            summary.generals += losses?.generals?.length || 0;
            summary.boss ||= Boolean(losses?.boss);
            for (const loss of losses?.byPlayer ?? []) {
                const playerID = Number(loss.playerID);
                const playerLoss = byPlayer.get(playerID) ?? { playerID, bandits: 0, generals: 0, boss: false };
                playerLoss.bandits += Number(loss.bandits) || 0;
                playerLoss.generals += loss.generals?.length || 0;
                playerLoss.boss ||= Boolean(loss.boss);
                byPlayer.set(playerID, playerLoss);
            }
        }
        summary.byPlayer = [...byPlayer.values()];
        return summary;
    };
    const totalLosses = {
        attacker: summarizeLosses("attacker"),
        defender: summarizeLosses("defender")
    };
    const sourceRound = rounds?.[rounds.length - 1] ?? null;
    const currentRound = sourceRound ? {
        roundNumber: sourceRound.roundNumber,
        attackerRolls: sourceRound.attackerRolls,
        defenderRolls: sourceRound.defenderRolls,
        attackerLosses: sourceRound.attackerLosses,
        attackerRollerID: sourceRound.attackerRollerID,
        defenderLosses: sourceRound.defenderLosses
    } : null;
    return {
        id, roomID, attackerID, defenderID, fromTerrID, toTerrID, status, winner, isDoubleAttack,
        nextAttackerRollerID, attacker, defender,
        policeDefender, defenderCanRetreat, retreatOptions, retreatingSide, pendingBossRetreat, gloryAwards, glorySharePending,
        pendingRetreatRequest, pendingBackshot, backshotResult, totalLosses,
        rollReadyPlayers: rollReadyPlayers ?? [],
        currentRound
    };
}

export async function loadServerMemory() {
    const dbPlayers = await readDatabaseTable("players");
    const dbRooms = await readDatabaseTable("rooms");
    const dbMaps = await readDatabaseTable("maps");

    if (!Array.isArray(dbPlayers) || !Array.isArray(dbRooms) || !Array.isArray(dbMaps)) {
        throw new Error("Could not load required players, rooms, and maps data from Supabase.");
    }

    for (const player of dbPlayers) playersDB.set(player.id, player);
    for (const room of dbRooms) {
        // The quest deck is dealt after the opening placement. A previous game's required
        // NOT NULL database value must not be reused while a new game's setup is in progress.
        if (room.gameState?.activePhase === "setup") room.questState = null;
        roomsDB.set(room.id, room);
        let roomWasUpdated = false;
        room.gameSettings ??= {};
        if (Object.hasOwn(room.gameSettings, "policeDefeatMultiplier")) {
            delete room.gameSettings.policeDefeatMultiplier;
            roomWasUpdated = true;
        }
        for (const [setting, value] of Object.entries({ initialBandits: 20, startingMoney: 1000, policeDepartments: 3, policeBandits: 15,
            policeRaid: 4, policeDefeatLimit: 8, questHandSize: 3 })) {
            if (!Number.isFinite(Number(room.gameSettings[setting]))) {
                room.gameSettings[setting] = value;
                roomWasUpdated = true;
            }
        }
        room.gameSettings.playerOrderMode ??= "manual";
        room.gameSettings.startingTerritoryMode ??= "random";
        room.gameSettings.policeDepartmentsMode ??= "auto";
        room.gameSettings.policeRaidMode ??= "auto";
        room.gameSettings.policeDefeatLimitMode ??= "auto";
        if (!(Number(room.gameSettings.gloryToWin) > 0) || Number(room.gameSettings.gloryToWin) === 7) {
            room.gameSettings.gloryToWin = DEFAULT_GLORY_TO_WIN;
            roomWasUpdated = true;
        }
        for (const player of room.playersState ?? []) {
            if (!Number.isFinite(Number(player.gloryPoints))) {
                player.gloryPoints = 0;
                roomWasUpdated = true;
            }
        }
        if (roomWasUpdated) {
            const { gameSettings, playersState } = room;
            const persisted = await writeDatabaseObject("rooms", "id", room.id, { gameSettings, playersState });
            if (!persisted) console.error(`[GLORY] Failed to initialize room ${room.id} glory fields.`);
        }
        const battle = room.activeTurn?.activeBattle;
        if (battle) {
            if (battle.status === "await_defender") battle.status = "await_rolls";
            if (battle.status === "fighting") {
                // Older servers stored every round before showing the battle.
                // No territory changes were committed yet, so resume from the initial armies.
                battle.status = "await_rolls";
                battle.rounds = [];
                battle.attacker = structuredClone(battle.initialAttacker);
                battle.defender = structuredClone(battle.initialDefender);
                delete battle.winner;
            }
            if (battle.status === "rolling" || battle.status === "resolving_retreat") {
                battle.status = "await_rolls";
                battle.rollReadyPlayers = [];
            }
            battle.rounds ??= [];
            battle.rollReadyPlayers ??= [];
            activeBattles.set(Number(room.id), battle);
        }
    }
    for (const map of dbMaps) mapsDB.set(map.id, map);
}

export function readMemoryValue(memoryMap, searchColumn, searchValue, returnColumn) {
    for (const object of memoryMap.values()) {
        if (object[searchColumn] === searchValue) {
            if (returnColumn === "*") return object;
            return object[returnColumn] ?? null;
        }
    }
    return null;
}

export function updateMemoryValue(memoryMap, id, column, value) {
    const object = memoryMap.get(Number(id)) ?? memoryMap.get(id);
    if (!object) { console.log(`Memory object '${id}' not found`); return false; }

    const tableName = memoryMap === roomsDB ? "rooms" : memoryMap === playersDB ? "players" : "maps";

    if (memoryMap === roomsDB) {
        object[column] = value;
        return true;
    }
    return persistNonRoomMemoryValue(memoryMap, tableName, id, column, value);
}

async function persistNonRoomMemoryValue(memoryMap, tableName, id, column, value) {
    let success;
    try { success = await writeDatabaseValue(tableName, "id", id, column, value); }
    catch (error) {
        console.error(`[DB] Update threw for ${tableName}.${column}, ID '${id}':`, error?.message ?? error);
        return false;
    }
    if (!success) { console.log(`Database update failed: ${tableName}.${column}, ID '${id}'`); return false; }
    const object = memoryMap.get(Number(id)) ?? memoryMap.get(id);
    if (object) object[column] = value;
    return true;
}
