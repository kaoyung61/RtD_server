import { mapsDB } from "../serverMemory.js";

const n = value => Number(value);

export function mapForRoom(room) {
    return [...mapsDB.values()].find(map => String(map.name) === String(room.map)
        || String(map.id) === String(room.map));
}

export function setupTargetsForRoom(room, playerID) {
    const stage = room.gameState.setup.stage;
    if (stage === "territories") return room.territoriesState
        .filter(territory => n(territory.owner) === 0)
        .map(territory => n(territory.id)).sort((a, b) => a - b);
    if (stage === "generals" || stage === "bosses") {
        return room.territoriesState.filter(territory => n(territory.owner) === n(playerID))
            .map(territory => n(territory.id));
    }

    const map = mapForRoom(room);
    const mapTerritories = map?.territories ?? map?.territory ?? [];
    const ownedIDs = new Set(room.territoriesState
        .filter(territory => n(territory.owner) === n(playerID))
        .map(territory => n(territory.id)));
    if (!ownedIDs.size || !mapTerritories.length) return [];

    const neighborsOf = territoryID => {
        const mapTerritory = mapTerritories.find(item => n(item.id) === n(territoryID));
        return (mapTerritory?.neighbors ?? mapTerritory?.near ?? []).map(n);
    };
    const freeNeighbors = room.territoriesState.filter(territory => {
        if (n(territory.owner) !== 0) return false;
        const territoryID = n(territory.id);
        if (neighborsOf(territoryID).some(neighborID => ownedIDs.has(neighborID))) return true;
        return [...ownedIDs].some(ownedID => neighborsOf(ownedID).includes(territoryID));
    }).map(territory => n(territory.id)).sort((a, b) => a - b);

    // Expand onto free neighboring territory first. If the frontier is blocked,
    // let the player finish placing the starting bandits on their own territory.
    return freeNeighbors.length
        ? freeNeighbors
        : room.territoriesState.filter(territory => n(territory.owner) === n(playerID))
            .map(territory => n(territory.id)).sort((a, b) => a - b);
}
