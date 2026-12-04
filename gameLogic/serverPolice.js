import { mapsDB, roomsDB, updateMemoryValue } from "../serverMemory.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { checkPoliceDefeatAfterAddition, policeFacilityCount } from "./glory.js";

const id = value => Number(value);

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
    const player = roomInfo.playersState.find(item => id(item.id) === id(playerID));
    if (!player) return { choices: [], events: [] };
    const due = (player.prisoners ?? []).filter(batch =>
        id(batch.releaseAfterPlayerTurn) === id(playerID)
        && Number(batch.releaseOnTurnNumber ?? 0) <= Number(roomInfo.gameState.turnNumber ?? 1));
    if (!due.length) return { choices: [], events: [] };
    const territories = roomInfo.territoriesState;
    const map = mapForRoom(roomInfo);
    const pending = [];
    const releaseEvents = [];
    const retainedDue = new Set();
    for (const batch of due) {
        if (batch.boss && player.boss) {
            const options = territories.filter(territory => id(territory.owner) === id(player.id)).map(territory => id(territory.id));
            if (!options.length) { retainedDue.add(batch); continue; }
            pending.push({ playerID: id(player.id), raidID: batch.raidID, kind: "boss", bandits: Number(batch.bandits) || 0,
                generalIds: [...(batch.generalIds ?? [])], options });
            continue;
        }
        const releaseEvent = { action: "released", playerID: id(player.id), playerName: player.name,
            bandits: 0, generals: 0, boss: false };
        const bossTerritory = territories.find(territory => id(territory.id) === id(player.boss?.pos)
            && id(territory.owner) === id(player.id));
        const returnTerritory = bossTerritory ?? territories.find(territory => id(territory.owner) === id(player.id));
        if ((Number(batch.bandits) || 0) > 0 && !returnTerritory) {
            retainedDue.add(batch);
            continue;
        }
        if (returnTerritory) {
            returnTerritory.bandits = (Number(returnTerritory.bandits) || 0) + (Number(batch.bandits) || 0);
            returnTerritory.activeBandits = (Number(returnTerritory.activeBandits) || 0) + (Number(batch.bandits) || 0);
            releaseEvent.bandits += Number(batch.bandits) || 0;
        }
        for (const generalId of batch.generalIds ?? []) {
            const general = (player.generals ?? []).find(item => String(item.id) === String(generalId));
            if (!general) continue;
            const occupiedAtBoss = (player.generals ?? []).some(item => item !== general && id(item.pos) === id(player.boss?.pos));
            if (!occupiedAtBoss && bossTerritory) {
                general.pos = id(bossTerritory.id);
                general.active = true;
                delete general.inPrison;
                releaseEvent.generals += 1;
                continue;
            }
            const bossMapTerritory = map?.territories?.find(item => id(item.id) === id(player.boss?.pos));
            const neighbors = (bossMapTerritory?.neighbors ?? bossMapTerritory?.near ?? []).map(id);
            const options = territories.filter(item => neighbors.includes(id(item.id)) && id(item.owner) === id(player.id)
                && !(player.generals ?? []).some(other => other !== general && id(other.pos) === id(item.id)));
            if (options.length) pending.push({ playerID: id(player.id), raidID: batch.raidID, kind: "general", generalId, options: options.map(item => id(item.id)) });
            else player.generals = player.generals.filter(item => item !== general);
        }
        if (releaseEvent.bandits || releaseEvent.generals) releaseEvents.push(releaseEvent);
    }
    player.prisoners = (player.prisoners ?? []).filter(batch => !due.includes(batch) || retainedDue.has(batch)
        || pending.some(choice => choice.raidID === batch.raidID));
    return { choices: pending, events: releaseEvents };
}

export async function resolvePolicePhase(roomInfo) {
    const policeCountBefore = policeFacilityCount(roomInfo);
    const settings = roomInfo.gameSettings ?? {};
    const activeIndex = Number(roomInfo.gameState.activePlayer);
    const playerOrder = settings.playerOrder ?? [];
    const activePlayerValue = Number.isInteger(activeIndex) && activeIndex > 0
        ? Number(playerOrder[activeIndex - 1])
        : Number(roomInfo.gameState.activePlayer);
    const triggerPlayerID = Number.isFinite(activePlayerValue) ? activePlayerValue : Number(playerOrder[0]);
    const attackOccurred = Boolean(roomInfo.activeTurn?.attackOccurred);
    const levelBefore = Math.max(0, Number(roomInfo.gameState.policeLevel) || 0);
    const raidThreshold = Math.max(1, Number(settings.policeRaid) || 5);
    const die = Math.floor(Math.random() * 6) + 1;
    const levelChange = attackOccurred ? (die === 6 ? 2 : 1) : (die === 1 ? -1 : 0);
    let level = Math.max(0, levelBefore + levelChange);
    const raidTriggered = level >= raidThreshold;
    if (raidTriggered) level = 0;
    roomInfo.gameState.policeLevel = level;
    delete roomInfo.gameState.policeCycle;
    delete roomInfo.gameState.pendingPoliceRaids;
    delete roomInfo.gameState.policePhaseRound;
    roomInfo.activeTurn ??= {};
    roomInfo.activeTurn.attackOccurred = false;

    const tension = {
        id: `${roomInfo.id}:${Number(roomInfo.gameState.turnNumber) || 1}:${triggerPlayerID}`,
        attacked: attackOccurred,
        die,
        levelChange,
        levelBefore,
        level,
        raidTriggered,
        raidThreshold
    };
    const report = [];
    const territories = roomInfo.territoriesState;
    if (raidTriggered) {
        const groups = territoryGroups(mapForRoom(roomInfo));
        const districtRoll = Math.floor(Math.random() * 8) + 1;
        const territoryRoll = Math.floor(Math.random() * 8) + 1;
        const raidID = tension.id;
        if (groups.length !== 8 || groups.some(group => group.length !== 8)) {
            report.push({ raidID, districtRoll, territoryRoll, error: "invalidMap" });
        } else {
            const region = groups[districtRoll - 1];
            const territoryID = region[territoryRoll - 1];
            const raidedTerritory = territories.find(t => id(t.id) === territoryID);
            if (!raidedTerritory) {
                report.push({ raidID, districtRoll, territoryRoll, territoryID, error: "territoryMissingFromRoom" });
            } else {
            const regionId = raidedTerritory?.region;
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
                const releasePlayerID = triggerIndex < 0 ? triggerPlayerID : id(playerOrder[(triggerIndex + 1) % playerOrder.length]);
                const releaseOnTurnNumber = Number(roomInfo.gameState.turnNumber ?? 1)
                    + (triggerIndex >= 0 && triggerIndex === playerOrder.length - 1 ? 1 : 0);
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
                    releaseAfterPlayerTurn: releasePlayerID,
                    releaseOnTurnNumber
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
            }
        }
    }
    await updateMemoryValue(roomsDB, roomInfo.id, "activeTurn", roomInfo.activeTurn);
    await updateMemoryValue(roomsDB, roomInfo.id, "gameState", roomInfo.gameState);
    await updateMemoryValue(roomsDB, roomInfo.id, "territoriesState", territories);
    await updateMemoryValue(roomsDB, roomInfo.id, "playersState", roomInfo.playersState);
    try {
        await checkPoliceDefeatAfterAddition(roomInfo, policeCountBefore);
    } catch (error) {
        console.error(`[POLICE] Could not evaluate police overrun in room ${roomInfo.id}:`, error?.message ?? error);
    }
    await sendALL_roomUPD("police", {
        roomID: roomInfo.id, policeLevel: roomInfo.gameState.policeLevel,
        policeTension: tension, report,
        gameState: roomInfo.gameState,
        roomState: { territoriesState: territories, playersState: roomInfo.playersState }
    });
    return report;
}

