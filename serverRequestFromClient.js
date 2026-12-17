import { roomsDB } from "./serverMemory.js";

import {    client_loginOnServer,
            client_authoriseOnServer,
            client_newRegistration,

            client_requestLobby,
            client_connectRoom,
            
            client_requestRoomState, client_requestQuestHand, client_updateRoomSettings,

            client_requestMapData,
            client_searchRooms, client_createRoom, client_joinRoom, client_requestMapsList,
            client_invitePlayer, client_respondRoomInvite
        } from "./gameLogic/serverLoginRequest.js";

import {    client_requestNextPhase,
            client_requestMove,
            client_choosePrisonRelease,
            client_chooseWageLoss,
            client_requestHire,
            client_undoLastPhase
        } from "./gameLogic/serverGameLogic.js";

import { client_requestAttack, client_battleRoll, client_battleDefenderDecision, client_requestBattleRetreat,
         client_chooseBattleRetreat, client_respondBattleRetreat, client_respondBattleBackshot, client_chooseBossRetreat, client_requestDoubleAttack,
         client_respondDoubleAttack, client_chooseDoubleAttackGlory } from "./gameLogic/serverBattle.js";
import { client_startNewGame, client_setupPlacement } from "./gameLogic/serverGameSetup.js";
import { client_claimQuest, client_adminReplaceQuest } from "./gameLogic/serverQuests.js";
import { client_claimGameVictory } from "./gameLogic/glory.js";
import { client_adminEditGame } from "./gameLogic/serverAdmin.js";



export async function clientRequest(socket, request) {
    const gameActionCommands = new Set([
        "requestNextPhase", "undoLastPhase", "choosePrisonRelease", "chooseWageLoss", "requestMove", "requestAttack", "battleRoll",
        "battleDefenderDecision", "requestBattleRetreat", "respondBattleRetreat", "respondBattleBackshot", "chooseBattleRetreat", "chooseBossRetreat", "requestHire", "requestDoubleAttack", "respondDoubleAttack", "claimQuest", "adminReplaceQuest"
    ]);
    const roomID = Number(request.data?.roomID);
    const room = Number.isFinite(roomID) ? roomsDB.get(roomID) : null;
    if (gameActionCommands.has(request.command) && (room?.gameState?.gameResult || room?.gameState?.gloryWinner)) {
        if (socket?.readyState === 1) {
            socket.send(JSON.stringify({ command: "battleError", text: "Игра завершена." }));
        }
        return;
    }
    switch (request.command) {

        //
        // from "./gameLogic/serverLoginRequest.js";
        //
        case "loginOnServer":
            return client_loginOnServer(socket, request.data);

        case "authoriseOnServer":
            return client_authoriseOnServer(socket, request.data);

        case "newClientRegistration":
            return client_newRegistration(socket, request.data);

        case "searchRooms":
            return client_searchRooms(socket, request.data);

        case "createRoom":
            return client_createRoom(socket, request.data);

        case "updateRoomSettings":
            return client_updateRoomSettings(socket, request.data);

        case "requestMapsList":
            return client_requestMapsList(socket);

        case "invitePlayer":
            return client_invitePlayer(socket, request.data);

        case "respondRoomInvite":
            return client_respondRoomInvite(socket, request.data);

        case "joinRoom":
            return client_joinRoom(socket, request.data);



        case "requestLobby":
            return client_requestLobby(socket, request);

        case "connectRoom":
            return client_connectRoom(socket, request);
 
        case "requestMapData":
            return client_requestMapData(socket, request);
        
        case "requestRoomState":
            return client_requestRoomState(socket, request);

        case "requestQuestHand":
            return client_requestQuestHand(socket, request);

        case "requestNextPhase":
            return client_requestNextPhase(socket, request.data);

        case "undoLastPhase":
            return client_undoLastPhase(socket, request.data);

        case "choosePrisonRelease":
            return client_choosePrisonRelease(socket, request.data);

        case "chooseWageLoss":
            return client_chooseWageLoss(socket, request.data);

        case "requestMove":
            return client_requestMove(socket, request.data);

        case "requestAttack":
            return client_requestAttack(socket, request.data);

        case "requestDoubleAttack":
            return client_requestDoubleAttack(socket, request.data);

        case "respondDoubleAttack":
            return client_respondDoubleAttack(socket, request.data);

        case "battleRoll":
            return client_battleRoll(socket, request.data);

        case "battleDefenderDecision":
            return client_battleDefenderDecision(socket, request.data);

        case "requestBattleRetreat":
            return client_requestBattleRetreat(socket, request.data);

        case "respondBattleRetreat":
            return client_respondBattleRetreat(socket, request.data);

        case "respondBattleBackshot":
            return client_respondBattleBackshot(socket, request.data);

        case "chooseBattleRetreat":
            return client_chooseBattleRetreat(socket, request.data);

        case "chooseBossRetreat":
            return client_chooseBossRetreat(socket, request.data);

        case "chooseDoubleAttackGlory":
            return client_chooseDoubleAttackGlory(socket, request.data);


        case "requestHire":
            return client_requestHire(socket, request.data);

        case "startNewGame":
            return client_startNewGame(socket, request.data);

        case "setupPlacement":
            return client_setupPlacement(socket, request.data);

        case "claimQuest":
            return client_claimQuest(socket, request.data);

        case "adminReplaceQuest":
            return client_adminReplaceQuest(socket, request.data);

        case "claimGameVictory":
            return client_claimGameVictory(socket, request.data);

        case "adminEditGame":
            return client_adminEditGame(socket, request.data);
        //
        // ELSE
        //
        default:
            console.log("Unknown request: ", request);

    }

}
