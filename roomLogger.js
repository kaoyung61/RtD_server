export function logRoom(roomID, event, details = {}) {
    const roomLabel = roomID === null || roomID === undefined || roomID === "" ? "unknown" : String(roomID);
    let payload = "";
    if (details && typeof details === "object" && Object.keys(details).length) {
        try { payload = ` ${JSON.stringify(details)}`; }
        catch { payload = " [details could not be serialized]"; }
    }
    console.info(`[ROOM ${roomLabel}] ${event}${payload}`);
}

export function roomActorName(roomInfo, playerID) {
    const id = Number(playerID);
    if (id === -1) return "Police (ID -1)";
    if (id === -2) return "Police department (ID -2)";
    if (id === 0) return "Free territory (ID 0)";
    return `Player ID ${Number.isFinite(id) ? id : String(playerID)}`;
}
