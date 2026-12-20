// Распределение запросов. Значение command пришло от клиента, а socket указывает на соединение отправителя.
// Подключаем данные в памяти сервера из ./serverMemory.js.
import { roomsDB } from "./serverMemory.js";

// Вход, состав комнат, личные задания и получение карты используют общие данные учётных записей.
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

// Здесь собраны команды, меняющие фазу, деньги и положение фигур вне боя.
import {    client_requestNextPhase,
            client_requestMove,
            client_choosePrisonRelease,
            client_chooseWageLoss,
            client_requestHire,
            client_undoLastPhase
        } from "./gameLogic/serverGameLogic.js";

// Для атаки и переговоров важен текущий шаг боя. Его проверяют обработчики боевых команд.
import { client_requestAttack, client_battleRoll, client_battleDefenderDecision, client_requestBattleRetreat,
         client_chooseBattleRetreat, client_respondBattleRetreat, client_respondBattleBackshot, client_chooseBossRetreat, client_requestDoubleAttack,
         client_respondDoubleAttack, client_chooseDoubleAttackGlory } from "./gameLogic/serverBattle.js";
// Перед первым ходом отдельные правила определяют, где игрок может расставить фигуры.
import { client_startNewGame, client_setupPlacement } from "./gameLogic/serverGameSetup.js";
// Личные задания можно предъявить самому или заменить по распоряжению администратора.
import { client_claimQuest, client_adminReplaceQuest } from "./gameLogic/serverQuests.js";
// Сервер сверяет право на победу с общим положением партии.
import { client_claimGameVictory } from "./gameLogic/glory.js";
// Ручные правки проходят отдельную проверку прав администратора.
import { client_adminEditGame } from "./gameLogic/serverAdmin.js";



// После проверки соединения выбирает обработчик по имени команды. Передаёт ему данные и возвращает результат
// выбранной ветки.
export async function clientRequest(socket, request) {
    // После победы запрещаем команды, способные изменить итог. Вход и просмотр комнаты должны остаться
    // доступными.
    const gameActionCommands = new Set([
        "requestNextPhase", "undoLastPhase", "choosePrisonRelease", "chooseWageLoss", "requestMove", "requestAttack", "battleRoll",
        "battleDefenderDecision", "requestBattleRetreat", "respondBattleRetreat", "respondBattleBackshot", "chooseBattleRetreat", "chooseBossRetreat", "requestHire", "requestDoubleAttack", "respondDoubleAttack", "claimQuest", "adminReplaceQuest"
    ]);
    // У каждой комнаты свой результат. Победа за одним столом не останавливает партии за другими.
    const roomID = Number(request.data?.roomID);
    const room = Number.isFinite(roomID) ? roomsDB.get(roomID) : null;
    // Если партия окончена, сообщаем причину только отправителю и не запускаем действие даже при повторном
    // нажатии.
    if (gameActionCommands.has(request.command) && (room?.gameState?.gameResult || room?.gameState?.gloryWinner)) {
        if (socket?.readyState === 1) {
            socket.send(JSON.stringify({ command: "battleError", text: "Игра завершена." }));
        }
        return;
    }
    // Название команды определяет, какие правила применить к данным из сообщения.
    switch (request.command) {

        //
        // from "./gameLogic/serverLoginRequest.js";
        //
        // Проверяем данные входа перед выдачей ключа доступа.
        case "loginOnServer":
            return client_loginOnServer(socket, request.data);

        // По сохранённому ключу связываем соединение с игроком, чтобы ему не пришлось снова вводить пароль.
        case "authoriseOnServer":
            return client_authoriseOnServer(socket, request.data);

        // Новая учётная запись нужна для постоянного места игрока в комнатах.
        case "newClientRegistration":
            return client_newRegistration(socket, request.data);

        // Перед вступлением игрок может отыскать подходящую комнату.
        case "searchRooms":
            return client_searchRooms(socket, request.data);

        // Новому столу понадобятся собственная карта, правила и администратор.
        case "createRoom":
            return client_createRoom(socket, request.data);

        // Изменить правила существующего стола можно только после проверки полномочий.
        case "updateRoomSettings":
            return client_updateRoomSettings(socket, request.data);

        // Для выбора карты показываем доступные на сервере варианты.
        case "requestMapsList":
            return client_requestMapsList(socket);

        // Предлагаем место конкретному игроку, оставляя решение за ним.
        case "invitePlayer":
            return client_invitePlayer(socket, request.data);

        // Принимаем согласие или отказ именно приглашённого игрока.
        case "respondRoomInvite":
            return client_respondRoomInvite(socket, request.data);

        // Проверяем возможность занять место в выбранной комнате.
        case "joinRoom":
            return client_joinRoom(socket, request.data);



        // Обновляем список комнат, в которые игрок может вернуться с начального экрана.
        case "requestLobby":
            return client_requestLobby(socket, request);

        // Восстанавливаем связь с комнатой, чтобы её дальнейшие события дошли до этого устройства.
        case "connectRoom":
            return client_connectRoom(socket, request);
 
        // Клиенту нужны контуры и связи участков для отрисовки карты.
        case "requestMapData":
            return client_requestMapData(socket, request);
        
        // В отличие от постоянной схемы карты, владельцы и войска меняются каждый ход. Здесь игрок запрашивает их
        // текущее положение.
        case "requestRoomState":
            return client_requestRoomState(socket, request);

        // Личные задания видит только владелец, поэтому их запрашивают отдельно от карты.
        case "requestQuestHand":
            return client_requestQuestHand(socket, request);

        // Прежде чем передать очередь, проверяем, завершены ли обязательные действия нынешней фазы.
        case "requestNextPhase":
            return client_requestNextPhase(socket, request.data);

        // Администратор может вернуть движение или наём к состоянию на начало фазы.
        case "undoLastPhase":
            return client_undoLastPhase(socket, request.data);

        // По выбранному участку решаем, куда поставить освобождённую фигуру.
        case "choosePrisonRelease":
            return client_choosePrisonRelease(socket, request.data);

        // Выбор игрока определяет, какой гарнизон сократится из-за нехватки зарплаты.
        case "chooseWageLoss":
            return client_chooseWageLoss(socket, request.data);

        // Сверяем путь и доступные силы до переноса отряда.
        case "requestMove":
            return client_requestMove(socket, request.data);

        // Проверяем, можно ли начать бой за соседнюю землю.
        case "requestAttack":
            return client_requestAttack(socket, request.data);

        // Организатор сначала предлагает союзнику условия. Бой начнётся только после согласия.
        case "requestDoubleAttack":
            return client_requestDoubleAttack(socket, request.data);

        // Ответ может изменить состав отряда, закрыть переговоры или запустить совместную атаку.
        case "respondDoubleAttack":
            return client_respondDoubleAttack(socket, request.data);

        // Отмечаем готовность участника. Бросок произойдёт, когда будут готовы все нужные стороны.
        case "battleRoll":
            return client_battleRoll(socket, request.data);

        // Защита решает, вступать ли в бой или искать путь отхода.
        case "battleDefenderDecision":
            return client_battleDefenderDecision(socket, request.data);

        // Просьба об отступлении открывает выбор. Фигуры пока остаются в бою.
        case "requestBattleRetreat":
            return client_requestBattleRetreat(socket, request.data);

        // Подтверждение фиксирует момент выхода, отказ возвращает игроков к броскам.
        case "respondBattleRetreat":
            return client_respondBattleRetreat(socket, request.data);

        // Соперник решает, уйдёт ли противник без дополнительных потерь.
        case "respondBattleBackshot":
            return client_respondBattleBackshot(socket, request.data);

        // По этому выбору уцелевшие защитники узнают, куда отойти.
        case "chooseBattleRetreat":
            return client_chooseBattleRetreat(socket, request.data);

        // Раненому боссу нужно отдельное убежище даже после окончания бросков.
        case "chooseBossRetreat":
            return client_chooseBossRetreat(socket, request.data);

        // После общего захвата организатор может передать помощнику очко славы.
        case "chooseDoubleAttackGlory":
            return client_chooseDoubleAttackGlory(socket, request.data);


        // Проверяем деньги и оставшийся лимит прежде, чем добавить подкрепление.
        case "requestHire":
            return client_requestHire(socket, request.data);

        // Создаём начальное положение партии по правилам комнаты.
        case "startNewGame":
            return client_startNewGame(socket, request.data);

        // Выбранный участок должен подходить для нынешнего этапа расстановки.
        case "setupPlacement":
            return client_setupPlacement(socket, request.data);

        // Сверяем предъявленные карты с событиями хода перед выдачей славы.
        case "claimQuest":
            return client_claimQuest(socket, request.data);

        // Замена задания касается руки одного игрока и требует прав администратора.
        case "adminReplaceQuest":
            return client_adminReplaceQuest(socket, request.data);

        // Проверяем условия конца игры до объявления победителя всей комнате.
        case "claimGameVictory":
            return client_claimGameVictory(socket, request.data);

        // Администратор может исправить положение на поле. Сначала проверяем допустимость новых значений.
        case "adminEditGame":
            return client_adminEditGame(socket, request.data);
        //
        // ELSE
        //
        // Неизвестная команда остаётся в журнале для разбора несовпадения версий клиента и сервера.
        default:
            console.log("Unknown request: ", request);

    }

}
