import { mapsDB } from "../serverMemory.js";

const n = value => Number(value);

export function mapForRoom(room) {
    return [...mapsDB.values()].find(map => String(map.name) === String(room.map)
        || String(map.id) === String(room.map));
}

export function setupTargetsForRoom(room, playerID) {
    const stage = room.gameState.setup.stage;
    if (stage === "generals" || stage === "bosses") {
        return room.territoriesState.filter(territory => n(territory.owner) === n(playerID))
            .map(territory => n(territory.id));
    }

    const map = mapForRoom(room);
    const owned = room.territoriesState.filter(territory => n(territory.owner) === n(playerID));
    const eligible = new Set(owned.map(territory => n(territory.id)));
    for (const territory of owned) {
        const mapTerritory = map?.territories?.find(item => n(item.id) === n(territory.id));
        for (const neighborID of mapTerritory?.neighbors ?? mapTerritory?.near ?? []) eligible.add(n(neighborID));
    }
    return [...eligible].filter(territoryID => {
        const territory = room.territoriesState.find(item => n(item.id) === territoryID);
        return territory && (n(territory.owner) === 0 || n(territory.owner) === n(playerID));
    }).sort((a, b) => a - b);
}
