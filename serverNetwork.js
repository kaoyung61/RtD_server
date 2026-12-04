import { WebSocketServer, WebSocket } from "ws";
import { clientRequest } from "./serverRequestFromClient.js";
import {playersDB, roomsDB, mapsDB, playerSockets, socketPlayers, withRoomStateLock} from "./serverMemory.js";

const roomMutationCommands = new Set([
    "requestNextPhase", "undoLastPhase", "choosePrisonRelease", "requestMove", "requestAttack", "battleRoll",
    "battleDefenderDecision", "requestBattleRetreat", "respondBattleRetreat", "respondBattleBackshot", "chooseBattleRetreat", "chooseBossRetreat",
    "requestHire", "requestDoubleAttack", "respondDoubleAttack", "chooseDoubleAttackGlory", "startNewGame", "setupPlacement", "claimQuest"
]);
const unauthenticatedCommands = new Set([
    "loginOnServer", "authoriseOnServer", "newClientRegistration", "requestMapsList", "requestMapData"
]);
const playerSessionRoles = new Map();
const revokedSockets = new WeakSet();

export function startWebSocket(server) {
    const wss = new WebSocketServer({ server });

    wss.on("connection", socket => {
        console.log("[WEBSOCKET] New Socket connected");
        //sendToSocket(socket, { command: "requestToken" });

        socket.on("message", message => {
            console.log("[IN ]", message.toString());
            try {
                void receiveMessage(socket, JSON.parse(message.toString())).catch(error => {
                    console.error("[REQUEST] ERROR:", error);
                    sendToSocket(socket, { command: "message", text: "Server could not process the request." });
                });
            } catch (error) {
                console.log("[IN  ] ERROR:", error);
                sendToSocket(socket, { type: "error", data: "Server error" });
            }
        });

        socket.on("close", () => {
            console.log("[WEBSOCKET] Socket closed");
            disconnectPlayer(socket);
        });
        socket.on("error", error => console.log("[WEBSOCKET] ERROR:", error));
    });
}

export function registerPlayer(socket, playerId, sessionRole = "primary") {
    if (!playerId) { console.log("[REG ] Player has no ID"); return false; }
    const role = sessionRole === "secondary" ? "secondary" : "primary";

    const oldSocket = playerSockets.get(playerId);
    if (oldSocket && oldSocket !== socket) {
        const oldRole = playerSessionRoles.get(playerId) ?? "primary";
        const oldSocketActive = oldSocket.readyState === WebSocket.OPEN || oldSocket.readyState === WebSocket.CONNECTING;
        if (role === "secondary" && oldRole === "primary" && oldSocketActive) {
            revokedSockets.add(socket);
            sendToSocket(socket, { command: "sessionConflict", playerID: Number(playerId), reason: "primary-session-active" });
            if (socket.readyState === WebSocket.OPEN) socket.close(4003, "Primary session is active");
            return false;
        }

        if (oldSocketActive) {
            revokedSockets.add(oldSocket);
            sendToSocket(oldSocket, {
                command: "sessionRevoked", playerID: Number(playerId),
                reason: role === "primary" ? "primary-session-started" : "session-replaced"
            });
        }
        socketPlayers.delete(oldSocket);
        if (oldSocketActive && oldSocket.readyState === WebSocket.OPEN) oldSocket.close(4001, "Session replaced");
    }

    const oldPlayerId = socketPlayers.get(socket);
    if (oldPlayerId && oldPlayerId !== playerId && playerSockets.get(oldPlayerId) === socket) {
        playerSockets.delete(oldPlayerId);
        playerSessionRoles.delete(oldPlayerId);
    }

    playerSockets.set(playerId, socket);
    socketPlayers.set(socket, playerId);
    playerSessionRoles.set(playerId, role);

    console.log(`[ REG ] Player '${playerId}' registered`);
    console.log("[ MEMORY ] Connected players:", [...playerSockets.keys()]);
    return true;
}

export function getPlayerId(socket) {
    return socketPlayers.get(socket);
}

export function sendToPlayer(playerId, data) {
    //console.log("func sendToPlayer: Searching:", playerId);
    //console.log("func sendToPlayer: Registered:", [...playerSockets.keys()]);
    const socket = playerSockets.get(playerId);
    if (!socket) { console.log(`[SEND] ERROR sendToPlayer: Player '${playerId}' not found`); return false; }

    //console.log(`func sendToPlayer: Player '${playerId}' found`);
    return sendToSocket(socket, data);
}

export function sendToSocket(socket, data) {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false;

    try {
        socket.send(JSON.stringify(data));
        return true;
    } catch (error) {
        console.log("[SEND] ERROR sendToSocket:", error);
        return false;
    }
}

function disconnectPlayer(socket) {
    const playerId = socketPlayers.get(socket);
    socketPlayers.delete(socket);

    if (!playerId) return;
    if (playerSockets.get(playerId) === socket) {
        playerSockets.delete(playerId);
        playerSessionRoles.delete(playerId);
    }

    console.log(`[DISCONNECT] Player '${playerId}' disconnected`);
}

async function receiveMessage(socket, data) {
    const rejectInactiveSocket = () => {
        sendToSocket(socket, { command: "sessionRejected", text: "Сессия завершена. Войдите в аккаунт снова." });
        if (socket.readyState === WebSocket.OPEN) socket.close(4001, "Authentication required");
    };
    if (revokedSockets.has(socket) || (!socketPlayers.has(socket) && !unauthenticatedCommands.has(data?.command))) {
        rejectInactiveSocket();
        return;
    }
    const roomID = Number(data?.data?.roomID);
    if (roomMutationCommands.has(data?.command) && Number.isFinite(roomID)) {
        await withRoomStateLock(roomID, () => {
            if (revokedSockets.has(socket) || !socketPlayers.has(socket)) {
                rejectInactiveSocket();
                return;
            }
            return clientRequest(socket, data);
        });
        return;
    }
    await clientRequest(socket, data);
}
