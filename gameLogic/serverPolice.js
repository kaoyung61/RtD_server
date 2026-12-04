import { mapsDB, roomsDB, updateMemoryValue } from "../serverMemory.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { checkPoliceDefeatAfterAddition, policeFacilityCount } from "./glory.js";
import { logRoom } from "../roomLogger.js";

const id = value => Number(value);

function changedRecord(before, after) {
    const changes = {};
    const unset = [];
    for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
        if (key === "id") continue;
        if (!Object.hasOwn(after ?? {}, key)) unset.push(key);
        else if (JSON.stringify(before?.[key]) !== JSON.stringify(after[key])) changes[key] = after[key];
    }
    return Object.keys(changes).length || unset.length ? { id: after.id, changes, unset } : null;
}

function mapForRoom(roomInfo) {
    const normalize = value => String(value).replace(/(?:_2)?_small$/i, "").replace(/_2$/i, "");
    return [...mapsDB.values()].find(map => map.name === String(roomInfo.map) || String(map.id) === String(roomInfo.map))
        ?? [...mapsDB.values()].find(map => normalize(map.name) === normalize(roomInfo.map))
        ?? null;
}

function territoryGroups(map) {
    let entries = [...(map?.territories ?? map?.territory ?? [])];
    if (!entries.length) {
        const roomTerritories = [...roomsDB.values()].find(room => room.map === map?.name)?.territoriesState ?? [];
        entries.push(...roomTerritories.map(({ id: territoryId, region }) => ({ id: territoryId, region })));
    }
    const regions = new Map();
    for (const territory of entries) {
        const region = Number(territory.region);
        if (!Number.isFinite(region)) continue;
        if (!regions.has(region)) regions.set(region, []);
        regions.get(region).push(id(territory.id));
    }
    return [...regions.entries()]
        .sort(([regionA], [regionB]) => regionA - regionB)
        .map(([, ids]) => ids.sort((a, b) => a - b));
}

export function releaseDuePrisoners(roomInfo, playerID) {
    const activePlayerID = id(playerID);
    const currentTurn = Number(roomInfo.gameState.turnNumber ?? 1);
    const completedPlayerTurns = Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0);
    const activePlayersCount = (roomInfo.playersState ?? []).filter(player => !player.eliminated).length;
    const territories = roomInfo.territoriesState;
    const map = mapForRoom(roomInfo);
    const pending = [];
    const releaseEvents = [];
    for (const owner of roomInfo.playersState ?? []) {
        const ownerID = id(owner.id);
        const bossTerritory = territories.find(territory => id(territory.id) === id(owner.boss?.pos)
            && id(territory.owner) === ownerID);
        const bossIsInPrison = Boolean(owner.boss?.inPrison);
        const remaining = [];
        for (const batch of owner.prisoners ?? []) {
            const releaseTurn = Number(batch.releaseOnTurnNumber ?? 0);
            const prisonTurn = Number(batch.prisonPlayerTurnSerial);
            const turnsInPrison = Number.isFinite(prisonTurn) ? completedPlayerTurns - prisonTurn : null;
            const isDue = turnsInPrison !== null
                ? turnsInPrison >= Math.max(1, activePlayersCount)
                : releaseTurn <= currentTurn;
            const raidTriggerID = Number(batch.policeTriggerPlayerID)
                || Number(String(batch.raidID ?? "").split(":").at(-1))
                || id(batch.releaseAfterPlayerTurn);
            const releaseBanditsNow = isDue && Number(batch.bandits) > 0 && !bossIsInPrison
                && (raidTriggerID === activePlayerID || (batch.banditsReleasePending && ownerID === activePlayerID));
            const generalIds = [...(batch.generalIds ?? [])];
            const releaseOtherUnitsNow = isDue && (batch.boss || generalIds.length > 0)
                && ownerID === activePlayerID;
            if (!releaseBanditsNow && !releaseOtherUnitsNow) {
                remaining.push(batch);
                continue;
            }

            const event = { action: "released", playerID: ownerID, playerName: owner.name,
                bandits: 0, generals: 0, boss: false };
            if (releaseBanditsNow) {
                if (bossTerritory) {
                    const count = Number(batch.bandits) || 0;
                    bossTerritory.bandits = (Number(bossTerritory.bandits) || 0) + count;
                    bossTerritory.activeBandits = (Number(bossTerritory.activeBandits) || 0) + count;
                    event.bandits += count;
                    batch.bandits = 0;
                    delete batch.banditsReleasePending;
                } else {
                    batch.banditsReleasePending = true;
                }
            }

            let retainBatch = Number(batch.bandits) > 0 || Boolean(batch.boss) || generalIds.length > 0;
            if (releaseOtherUnitsNow && batch.boss && owner.boss) {
                const options = territories.filter(territory => id(territory.owner) === ownerID).map(territory => id(territory.id));
                if (options.length) {
                    pending.push({ playerID: ownerID, raidID: batch.raidID, kind: "boss", bandits: Number(batch.bandits) || 0,
                        generalIds, options });
                }
                retainBatch = true;
            } else if (releaseOtherUnitsNow) {
                const unresolvedGenerals = [];
                for (const generalId of generalIds) {
                    const general = (owner.generals ?? []).find(item => String(item.id) === String(generalId));
                    if (!general) continue;
                    const occupiedAtBoss = (owner.generals ?? []).some(item => item !== general && id(item.pos) === id(owner.boss?.pos));
                    if (!occupiedAtBoss && bossTerritory) {
                        general.pos = id(bossTerritory.id);
                        general.active = true;
                        delete general.inPrison;
                        event.generals += 1;
                        continue;
                    }
                    const bossMapTerritory = map?.territories?.find(item => id(item.id) === id(owner.boss?.pos));
                    const neighbors = (bossMapTerritory?.neighbors ?? bossMapTerritory?.near ?? []).map(id);
                    const options = territories.filter(item => neighbors.includes(id(item.id)) && id(item.owner) === ownerID
                        && !(owner.generals ?? []).some(other => other !== general && id(other.pos) === id(item.id)));
                    if (options.length) {
                        pending.push({ playerID: ownerID, raidID: batch.raidID, kind: "general", generalId,
                            options: options.map(item => id(item.id)) });
                        unresolvedGenerals.push(generalId);
                    } else owner.generals = owner.generals.filter(item => item !== general);
                }
                batch.generalIds = unresolvedGenerals;
                retainBatch = Number(batch.bandits) > 0 || Boolean(batch.boss) || unresolvedGenerals.length > 0;
            }
            if (event.bandits || event.generals) releaseEvents.push(event);
            if (retainBatch) remaining.push(batch);
        }
        owner.prisoners = remaining;
    }
    return { choices: pending, events: releaseEvents };
}

export async function resolvePolicePhase(roomInfo) {
    const previousTerritories = new Map((roomInfo.territoriesState ?? []).map(item => [id(item.id), structuredClone(item)]));
    const previousPlayers = new Map((roomInfo.playersState ?? []).map(item => [id(item.id), structuredClone(item)]));
    const policeCountBefore = policeFacilityCount(roomInfo);
    const settings = roomInfo.gameSettings ?? {};
    const activeIndex = Number(roomInfo.gameState.activePlayer);
    const playerOrder = settings.playerOrder ?? [];
    const activePlayerValue = Number.isInteger(activeIndex) && activeIndex > 0
        ? Number(playerOrder[activeIndex - 1])
        : Number(roomInfo.gameState.activePlayer);
    const triggerPlayerID = Number.isFinite(activePlayerValue) ? activePlayerValue : Number(playerOrder[0]);
    const storedEscalationCount = Number(roomInfo.activeTurn?.policeEscalationAttackCount);
    const attackOccurred = Number.isFinite(storedEscalationCount)
        ? storedEscalationCount > 0
        : Boolean(roomInfo.activeTurn?.attackOccurred);
    const policeAttackOccurred = Boolean(roomInfo.activeTurn?.policeAttackOccurred);
    const levelBefore = Math.max(0, Number(roomInfo.gameState.policeLevel) || 0);
    const raidThreshold = Math.max(1, Number(settings.policeRaid) || 5);
    const dice = policeAttackOccurred
        ? [Math.floor(Math.random() * 6) + 1, Math.floor(Math.random() * 6) + 1]
        : [Math.floor(Math.random() * 6) + 1];
    const die = dice[0];
    const levelChange = attackOccurred
        ? (dice.includes(6) ? 2 : 1)
        : (die === 1 && levelBefore > 0 ? -1 : 0);
    let level = Math.max(0, levelBefore + levelChange);
    const raidTriggered = level >= raidThreshold;
    if (raidTriggered) level = 0;
    roomInfo.gameState.policeLevel = level;
    delete roomInfo.gameState.policeCycle;
    delete roomInfo.gameState.pendingPoliceRaids;
    delete roomInfo.gameState.policePhaseRound;
    roomInfo.activeTurn ??= {};
    roomInfo.activeTurn.attackOccurred = false;
    roomInfo.activeTurn.policeEscalationAttackCount = 0;
    roomInfo.activeTurn.policeAttackOccurred = false;

    const tension = {
        id: `${roomInfo.id}:${Number(roomInfo.gameState.turnNumber) || 1}:${triggerPlayerID}`,
        attacked: attackOccurred,
        policeAttacked: policeAttackOccurred,
        die,
        dice,
        levelChange,
        levelBefore,
        level,
        raidTriggered,
        raidThreshold
    };
    const report = [];
    let raidLog = { status: "not_triggered" };
    const territories = roomInfo.territoriesState;
    if (raidTriggered) {
        const groups = territoryGroups(mapForRoom(roomInfo));
        const districtRoll = groups.length ? Math.floor(Math.random() * groups.length) + 1 : 0;
        const selectedRegion = groups[districtRoll - 1];
        const territoryRoll = selectedRegion?.length ? Math.floor(Math.random() * selectedRegion.length) + 1 : 0;
        const raidID = tension.id;
        if (!groups.length || !territoryRoll) {
            report.push({ raidID, districtRoll, territoryRoll, error: "invalidMap" });
            raidLog = { status: "failed", raidID, districtRoll, territoryRoll, reason: "invalidMap" };
        } else {
            const territoryID = selectedRegion[territoryRoll - 1];
            const raidedTerritory = territories.find(t => id(t.id) === territoryID);
            if (!raidedTerritory) {
                report.push({ raidID, districtRoll, territoryRoll, territoryID, error: "territoryMissingFromRoom" });
                raidLog = { status: "failed", raidID, districtRoll, territoryRoll, territoryID,
                    reason: "territoryMissingFromRoom" };
            } else {
            const regionId = raidedTerritory?.region;
            const ownerBefore = Number(raidedTerritory.owner);
            let seizedBandits = 0;
            let seizedGenerals = 0;
            let seizedBosses = 0;
            const affectedPlayers = new Set();
            const prisonEvents = [];
            for (const player of roomInfo.playersState) {
                const playerId = id(player.id);
                const ownsTerritory = id(raidedTerritory?.owner) === playerId;
                const bandits = ownsTerritory ? Math.max(0, Number(raidedTerritory.bandits) || 0) : 0;
                const bossInTerritory = id(player.boss?.pos) === territoryID;
                const jailedGenerals = (player.generals ?? []).filter(general => id(general.pos) === territoryID);
                if (!bandits && !bossInTerritory && !jailedGenerals.length) continue;

                affectedPlayers.add(playerId);
                prisonEvents.push({ action: "jailed", playerID: playerId, playerName: player.name,
                    bandits, generals: jailedGenerals.length, boss: bossInTerritory });
                seizedBandits += bandits;
                seizedGenerals += jailedGenerals.length;
                if (bossInTerritory) seizedBosses += 1;
                const triggerIndex = playerOrder.findIndex(playerID => id(playerID) === triggerPlayerID);
                const releaseOnTurnNumber = Number(roomInfo.gameState.turnNumber ?? 1) + 1;
                player.prisoners ??= [];
                const generalIds = jailedGenerals.map(general => {
                    general.id ??= `${playerId}:general:${Number(roomInfo.gameState.turnNumber ?? 1)}:${(player.generals ?? []).indexOf(general)}`;
                    return general.id;
                });
                player.prisoners.push({
                    raidID,
                    capturedTerritoryID: territoryID,
                    bandits,
                    generalIds,
                    boss: bossInTerritory,
                    policeTriggerPlayerID: triggerPlayerID,
                    releaseAfterPlayerTurn: triggerPlayerID,
                    releaseOnTurnNumber,
                    prisonPlayerTurnSerial: Math.max(0, Number(roomInfo.gameState.completedPlayerTurns) || 0)
                });
                if (bossInTerritory && player.boss) player.boss = { ...player.boss, pos: null, active: false, inPrison: true };
                jailedGenerals.forEach(general => { general.pos = null; general.active = false; general.inPrison = true; });
            }
            if (raidedTerritory && (seizedBandits || seizedGenerals || seizedBosses)) {
                raidedTerritory.owner = 0;
                raidedTerritory.bandits = 0;
                raidedTerritory.activeBandits = 0;
            }
            if (raidedTerritory && id(raidedTerritory.owner) !== -1 && id(raidedTerritory.owner) !== -2) {
                raidedTerritory.owner = -1;
                const configuredPoliceBandits = Number(settings.policeBandits);
                const policeBandits = Number.isFinite(configuredPoliceBandits)
                    ? Math.max(0, configuredPoliceBandits) : 15;
                raidedTerritory.bandits = policeBandits;
                raidedTerritory.activeBandits = policeBandits;
            }
            report.push({ raidID, districtRoll, territoryRoll, territoryID, region: regionId,
                level: raidThreshold, seizedBandits, seizedGenerals, seizedBosses, affectedPlayers: affectedPlayers.size,
                prisonEvents });
            raidLog = { status: "executed", raidID, districtRoll, territoryRoll, territoryID, region: regionId,
                ownerBefore, ownerAfter: Number(raidedTerritory.owner), seizedBandits, seizedGenerals,
                seizedBosses, affectedPlayers: [...affectedPlayers],
                prisonEvents: prisonEvents.map(({ playerID, bandits, generals, boss }) => ({ playerID, bandits, generals, boss })) };
            }
        }
    }
    const saved = {
        activeTurn: await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn),
        gameState: await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState),
        territories: await updateMemoryValue(roomsDB, roomInfo.id, "territoriesState", territories),
        players: await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState)
    };
    try {
        await checkPoliceDefeatAfterAddition(roomInfo, policeCountBefore);
    } catch (error) {
        logRoom(roomInfo.id, "POLICE_OVERRUN_CHECK_FAILED", { error: error?.message ?? String(error) });
    }
    logRoom(roomInfo.id, "POLICE_PHASE_RESOLVED", {
        turn: Number(roomInfo.gameState.turnNumber) || 1, triggerPlayerID: triggerPlayerID || null,
        attacked: attackOccurred, policeAttacked: policeAttackOccurred,
        levelBefore: tension.levelBefore, dice, levelChange, levelAfter: roomInfo.gameState.policeLevel,
        raidThreshold, raidTriggered, raid: raidLog, saved
    });
    await sendALL_roomUPD("police", {
        roomID: roomInfo.id, policeLevel: roomInfo.gameState.policeLevel,
        policeTension: tension,
        raidReport: report.find(event => event.territoryID !== undefined || event.error) ?? null,
        territories: territories.map(item => changedRecord(previousTerritories.get(id(item.id)), item)).filter(Boolean),
        players: roomInfo.playersState.map(item => changedRecord(previousPlayers.get(id(item.id)), item)).filter(Boolean),
        gameResult: roomInfo.gameState.gameResult ?? null,
        gloryWinner: roomInfo.gameState.gloryWinner ?? null
    });
    return report;
}

