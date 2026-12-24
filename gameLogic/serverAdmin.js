// Ручные правки администратора. Здесь сервер проверяет права и согласует изменения карты, командиров и
// заключённых.
// Подключаем обмен сообщениями с игроками из ./serverNetwork.js.
import { getPlayerId, sendToPlayer } from "../serverNetwork.js";
// Правки администратора должны попасть в состояние комнаты и на экраны всех участников.
import { roomsDB, withRoomStateLock } from "../serverMemory.js";
import { writeDatabaseObject } from "../serverDatabase.js";
import { sendALL_roomUPD } from "./serverLoginRequest.js";
import { syncPrisonSlots } from "./serverPrisonSlots.js";

// При разборе поля редактора возвращает его числовое значение.
const n = value => Number(value);
// Для проверки поля возвращает true, если значение можно превратить в конечное число.
const finite = value => Number.isFinite(Number(value));
// Перед сохранением количества возвращает целое число в пределах от 0 до 100 000 для числового ввода.
const clampCount = value => Math.max(0, Math.min(100000, Math.floor(Number(value) || 0)));

// При неверной правке посылает объяснение тому, кто открыл редактор. Значение не возвращает.
function sendError(playerID, text) {
    // Причину отказа показываем только тому, кто пытался применить правку.
    sendToPlayer(playerID, { command: "battleError", text });
}

// При проверке позиции возвращает номер существующей территории, пустую позицию или признак ошибки.
function validPosition(value, territories, allowNull = true) {
    // Для фигуры вне карты можно разрешить пустую позицию. В остальных случаях нужен существующий участок.
    if (allowNull && (value === null || value === "")) return null;
    // position — место фигуры или позиция элемента.
    const position = Number(value);
    return territories.some(item => n(item.id) === position) ? position : undefined;
}

// При размещении фигуры возвращает true, если указанная территория принадлежит её игроку.
function ownsPosition(position, territories, ownerID) {
    // Наличие территории на карте недостаточно. Для размещения командира она должна принадлежать его игроку.
    return territories.some(item => n(item.id) === position && n(item.owner) === n(ownerID));
}

// При ручной отправке в тюрьму или освобождении согласует список заключённых с положением фигуры. Возвращает
// признак изменения списка.
function syncManualPrisonEntry(player, kind, generalID, jailed, capturedTerritoryID = null) {
    // Сравним тюрьму до и после правки, чтобы отправлять её только при реальном изменении.
    const before = JSON.stringify(player.prisoners ?? []);
    player.prisoners ??= [];
    // generalKey — номер генерала, чтобы отличить его от остальных.
    const generalKey = String(generalID ?? "");
    // Убираем старую привязку фигуры к аресту. Иначе после ручного переноса она могла бы освободиться второй раз.
    for (const batch of player.prisoners) {
        if (kind === "boss") batch.boss = false;
        else batch.generalIds = (Array.isArray(batch.generalIds) ? batch.generalIds : []).filter(id => String(id) !== generalKey);
    }
    // Ручные аресты храним отдельно от полицейских облав. Повторная правка использует группу этого игрока.
    if (jailed) {
        // raidID — номер рейда для связи всех арестов.
        const raidID = `admin:${player.id}`;
        // batch — группа заключённых с общим основанием ареста.
        let batch = player.prisoners.find(item => String(item.raidID) === raidID);
        if (!batch) {
            // Создаём отдельную пустую группу для ручного ареста. Дальше добавим туда указанного босса или генерала.
            batch = { raidID, capturedTerritoryID: capturedTerritoryID ?? 0, bandits: 0, generalIds: [], boss: false, adminManual: true };
            player.prisoners.push(batch);
        }
        // В одной группе может быть один босс и несколько генералов с разными номерами.
        if (kind === "boss") batch.boss = true;
        else if (!batch.generalIds.some(id => String(id) === generalKey)) batch.generalIds.push(generalID);
    }
    // Пустой арест больше не должен появляться на карте или участвовать в освобождении.
    player.prisoners = player.prisoners.filter(batch => Number(batch.bandits) > 0 || batch.boss || (batch.generalIds ?? []).length > 0);
    return before !== JSON.stringify(player.prisoners);
}

// По команде редактора проверяет права администратора и допустимость правок, меняет состояние и оповещает
// комнату. Возвращает результат операции в очереди.
export async function client_adminEditGame(socket, request = {}) {
    // По соединению узнаём администратора, а по номеру комнаты находим партию для исправления.
    const playerID = n(getPlayerId(socket));
    const roomID = n(request.roomID);
    // Когда предыдущие изменения комнаты закончены, проверяем права и применяем правку. Результат этой функции
    // получит очередь комнаты.
    return withRoomStateLock(roomID, async () => {
        // Проверяем полномочия до любых изменений. Администратор одного стола не может править соседний.
        const room = roomsDB.get(roomID);
        if (!room) return sendError(playerID, "Комната не найдена.");
        if (n(room.adminPlayerID) !== playerID) return sendError(playerID, "Редактировать игру может только администратор комнаты.");
        // Редактор рассчитан на уже расставленные фигуры действующей партии.
        if (!Array.isArray(room.territoriesState) || !Array.isArray(room.playersState)) return sendError(playerID, "Сначала начните игру.");
        if (room.gameState?.setup && room.gameState.setup.stage !== "complete") return sendError(playerID, "Дождитесь завершения начальной расстановки.");
        if (room.gameState?.gameResult || room.gameState?.gloryWinner) return sendError(playerID, "Нельзя редактировать завершённую игру.");

        // При правке отдельных фигур и земель проверяем, что указанные игрок и участок ещё существуют.
        const player = request.playerID == null ? null : room.playersState.find(item => n(item.id) === n(request.playerID));
        const territory = request.territoryID == null ? null : room.territoriesState.find(item => n(item.id) === n(request.territoryID));
        if (request.playerID != null && !player) return sendError(playerID, "Игрок не найден.");
        if (request.territoryID != null && !territory) return sendError(playerID, "Территория не найдена.");
        // Изменения игрока, земли и общих правил отправим раздельно. Неуказанные поля сохраняют старые значения.
        const playerChanges = {};
        const territoryChanges = {};
        const gameStateChanges = {};
        // В fields берём изменённые администратором поля. Если правок нет, работаем с пустой записью.
        const fields = request.fields ?? {};

        // Пустое поле оставляет баланс в покое. Для указанной правки требуется числовое значение.
        for (const key of ["playerMoney", "gloryPoints"]) {
            if (!Object.hasOwn(fields, key)) continue;
            if (!player || !finite(fields[key])) return sendError(playerID, "Укажите игрока и корректное числовое значение.");
            // В value переводим введённое администратором значение поля в число перед проверкой.
            const value = Number(fields[key]);
            // Слава влияет на победу, а деньги меняют возможность найма и прогноз следующего хода.
            if (key === "gloryPoints") player.gloryPoints = clampCount(value);
            else {
                player.balance ??= { playerMoney: 0, playerMoneyNextMove: 0 };
                // К прогнозу прибавляем разницу между новым и прежним кошельком. Иначе исправление денег исказило бы прогноз
                // дохода.
                const delta = value - (Number(player.balance.playerMoney) || 0);
                player.balance.playerMoney = value;
                // Прибавляем к прогнозу на следующий ход разницу между новым и прежним количеством денег.
                player.balance.playerMoneyNextMove = (Number(player.balance.playerMoneyNextMove) || 0) + delta;
                if (Object.hasOwn(player, "money")) player.money = value;
            }
            playerChanges[key] = key === "playerMoney" ? { ...player.balance } : player.gloryPoints;
        }
        // У действующего босса должно остаться от одной до ста целых жизней.
        if (Object.hasOwn(fields, "bossLife")) {
            const life = Number(fields.bossLife);
            if (!player || !Number.isInteger(life) || life < 1 || life > 100) return sendError(playerID, "Жизни босса должны быть целым числом от 1 до 100.");
            player.life = life;
            playerChanges.life = life;
        }
        // Отметка о выбывании влияет и на право отдавать команды, и на дальнейшую очередь.
        if (Object.hasOwn(fields, "eliminated")) {
            if (!player) return sendError(playerID, "Укажите игрока для изменения состояния.");
            player.eliminated = Boolean(fields.eliminated);
            // Выбывшего убираем из состава играющих. При возвращении добавляем ровно один раз.
            if (player.eliminated) {
                room.gameSettings.playingPlayerIDs = (room.gameSettings.playingPlayerIDs ?? room.gameSettings.playerOrder ?? [])
                    .filter(id => n(id) !== n(player.id));
            } else if (!(room.gameSettings.playingPlayerIDs ?? []).some(id => n(id) === n(player.id))) {
                room.gameSettings.playingPlayerIDs ??= [...(room.gameSettings.playerOrder ?? [])];
                room.gameSettings.playingPlayerIDs.push(n(player.id));
            }
            playerChanges.eliminated = player.eliminated;
        }
        // Для списка заключённых берём отдельную копию. Изменения формы не должны подменить уже подготовленный ответ.
        if (Object.hasOwn(fields, "prisoners")) {
            if (!player || !Array.isArray(fields.prisoners)) return sendError(playerID, "Укажите арестованных в корректном формате.");
            player.prisoners = structuredClone(fields.prisoners);
            playerChanges.prisoners = structuredClone(player.prisoners);
        }
        // Босс может находиться в тюрьме или на своей земле. Заключённому позиция на карте не нужна.
        if (Object.hasOwn(fields, "bossState") || Object.hasOwn(fields, "bossPos")) {
            if (!player) return sendError(playerID, "Укажите игрока для изменения босса.");
            const state = String(fields.bossState ?? fields.bossPos ?? "");
            const jailed = state === "prison";
            // Не позволяем поставить босса на неизвестную или чужую землю.
            const position = jailed ? null : validPosition(state, room.territoriesState, false);
            if (position === undefined) return sendError(playerID, "Босс должен находиться на территории или в тюрьме.");
            if (!jailed && !ownsPosition(position, room.territoriesState, player.id)) return sendError(playerID, "Выберите территорию владельца босса.");
            // При переводе в тюрьму босс исчезает с карты и теряет возможность двигаться.
            const oldPosition = player.boss?.pos ?? null;
            player.boss ??= { pos: null, active: true };
            player.boss.pos = position;
            player.boss.active = position !== null;
            if (jailed) player.boss.inPrison = true;
            else delete player.boss.inPrison;
            // Согласуем два представления одной фигуры. В карточке и в списке заключённых босс должен иметь один статус.
            playerChanges.boss = structuredClone(player.boss);
            if (syncManualPrisonEntry(player, "boss", null, jailed, oldPosition)) playerChanges.prisoners = structuredClone(player.prisoners);
        }
        // Номера генералов в форме относятся к списку до исправлений. Поэтому удаления откладываем.
        if (Object.hasOwn(fields, "generalStates")) {
            if (!player || !Array.isArray(fields.generalStates)) return sendError(playerID, "Укажите положение генералов в корректном формате.");
            player.generals ??= [];
            // removedIndexes — выбывшие генералы для пересчёта позиций в списке.
            const removedIndexes = new Set();
            const originalCount = player.generals.length;
            // Запоминаем номера удаляемых генералов и проверяем их по исходному размеру списка.
            for (const state of fields.generalStates) {
                const index = Number(state?.index);
                if (state?.status === "remove") {
                    if (!Number.isInteger(index) || index < 0 || index >= originalCount) return sendError(playerID, "Удаляемый генерал не найден.");
                    removedIndexes.add(index);
                    continue;
                }
                // Отличаем добавление нового командира от исправления уже существующего.
                let general = Number.isInteger(index) ? player.generals[index] : null;
                const isNew = !general && state?.isNew === true && index === player.generals.length;
                if (!general && !isNew) return sendError(playerID, "Один из выбранных генералов не найден.");
                // Разрешены два места для живой фигуры. Это тюрьма и территория игрока.
                const status = String(state.status ?? "");
                if (!["prison", "territory"].includes(status)) return sendError(playerID, "Выберите корректное положение генерала.");
                const jailed = status === "prison";
                // На карте проверяем и существование земли, и право владельца разместить здесь генерала.
                const oldPosition = general?.pos ?? null;
                const position = jailed ? null : validPosition(state.territoryID, room.territoriesState, false);
                if (position === undefined) return sendError(playerID, "Выберите территорию или задайте положение генерала.");
                if (!jailed && !ownsPosition(position, room.territoriesState, player.id)) return sendError(playerID, "Выберите территорию владельца генерала.");
                // Новому генералу нужен постоянный номер. Он сохранится и после изменения порядка фигур.
                if (isNew) {
                    // Для нового генерала создаём уникальный номер. До назначения позиции он не участвует в действиях на карте.
                    general = { id: `${player.id}:general:${Date.now()}:${index}`, pos: null, active: false };
                    player.generals.push(general);
                }
                general.id ??= `${player.id}:general:admin:${index}`;
                // Заключённым не разрешаем двигаться. При возврате на карту убираем старую отметку об аресте.
                general.pos = position;
                general.active = position !== null;
                if (jailed) general.inPrison = true;
                else delete general.inPrison;
                // По номеру генерала обновляем также запись тюрьмы, чтобы при освобождении не появилась копия.
                if (syncManualPrisonEntry(player, "general", general.id, jailed, oldPosition)) playerChanges.prisoners = structuredClone(player.prisoners);
            }
            // Удаляем с конца списка, иначе номера ещё не обработанных генералов сместятся.
            for (const index of [...removedIndexes].sort((a, b) => b - a)) {
                const general = player.generals[index];
                // Удалённая фигура не должна остаться в списке ожидающих освобождения.
                if (general.id != null && syncManualPrisonEntry(player, "general", general.id, false)) {
                    playerChanges.prisoners = structuredClone(player.prisoners);
                }
                player.generals.splice(index, 1);
            }
            // Клиенту нужен новый порядок целиком, чтобы следующие правки попадали в нужного генерала.
            if (fields.generalStates.length) playerChanges.generals = structuredClone(player.generals);
        }

        // Разрешаем менять четыре свойства территории. В key по очереди будут владелец, число бандитов, число активных
        // бандитов и район.
        for (const key of ["owner", "bandits", "activeBandits", "region"]) {
            // Даже при одной изменённой цифре важно проверить, к какому участку она относится.
            if (!Object.hasOwn(fields, key)) continue;
            if (!territory || !finite(fields[key])) return sendError(playerID, "Укажите территорию и корректное значение.");
            // Владелец определяет цвет и доступные действия. Допускаются игровые номера и служебные коды земли.
            if (key === "owner") {
                const owner = Number(fields[key]);
                // Владельцем может быть игрок комнаты, один из двух типов полиции или никто. Для проверки берём номер каждого
                // игрока как число.
                if (![0, -1, -2, ...room.playersState.map(item => n(item.id))].includes(owner)) return sendError(playerID, "Такого владельца территории не существует.");
                territory.owner = owner;
            // Номер района влияет на монополии. Храним целый номер из разрешённого диапазона.
            } else if (key === "region") {
                const region = Math.floor(Number(fields[key]));
                if (region < 1 || region > 999) return sendError(playerID, "Номер района должен быть от 1 до 999.");
                territory.region = region;
            // Численность гарнизона не может стать отрицательной или дробной.
            } else territory[key] = clampCount(fields[key]);
            territoryChanges[key] = territory[key];
        }
        // Напряжение влияет на следующую проверку облавы. Используем единое значение для всей комнаты.
        if (Object.hasOwn(fields, "policeLevel")) {
            if (!finite(fields.policeLevel)) return sendError(playerID, "Укажите корректный уровень полиции.");
            room.gameState.policeLevel = clampCount(fields.policeLevel);
            gameStateChanges.policeLevel = room.gameState.policeLevel;
        }
        // Выбранная фаза должна присутствовать в расписании комнаты. Сервер хранит её место в списке.
        if (Object.hasOwn(fields, "activePhase")) {
            if (!room.gameSettings.phaseOrder.includes(fields.activePhase)) return sendError(playerID, "Выберите фазу из настроек игры.");
            room.gameState.activePhase = room.gameSettings.phaseOrder.indexOf(fields.activePhase);
            gameStateChanges.activePhase = room.gameState.activePhase;
        }
        // Место в очереди отличается от номера игрока. При передаче хода находим позицию с отсчётом от единицы.
        if (Object.hasOwn(fields, "activePlayer")) {
            if (!room.gameSettings.playerOrder.some(id => n(id) === n(fields.activePlayer))) return sendError(playerID, "Выберите игрока из очереди игры.");
            room.gameState.activePlayer = room.gameSettings.playerOrder.findIndex(id => n(id) === n(fields.activePlayer)) + 1;
            gameStateChanges.activePlayer = room.gameState.activePlayer;
        }
        // Номер круга влияет на сроки событий. Первый круг имеет номер один.
        if (Object.hasOwn(fields, "turnNumber")) {
            if (!finite(fields.turnNumber) || Number(fields.turnNumber) < 1) return sendError(playerID, "Номер хода должен быть не меньше 1.");
            room.gameState.turnNumber = Math.floor(Number(fields.turnNumber));
            gameStateChanges.turnNumber = room.gameState.turnNumber;
        }
        // Без фактических изменений не записываем комнату и не тревожим остальные экраны.
        if (!Object.keys(playerChanges).length && !Object.keys(territoryChanges).length && !Object.keys(gameStateChanges).length) {
            return sendError(playerID, "Нет изменений для применения.");
        }

        // Перед объявлением правки сохраняем связанные части партии вместе.
        const slotChanges = syncPrisonSlots(room.playersState);
        const playerPatches = new Map(slotChanges.map(owner => [owner.id, { id: owner.id,
            changes: { prisonSlot: owner.prisonSlot }, unset: [] }]));
        if (player) playerPatches.set(player.id, { id: player.id,
            changes: { ...playerPatches.get(player.id)?.changes, ...playerChanges }, unset: [] });
        const saved = await writeDatabaseObject("rooms", "id", roomID, {
            gameState: room.gameState, gameSettings: room.gameSettings,
            playersState: room.playersState, territoriesState: room.territoriesState,
            activeTurn: room.activeTurn
        });
        // При ошибке записи администратор получает причину, а участникам не уходит подтверждение успеха.
        if (!saved || saved.databaseError) return sendError(playerID, "Не удалось сохранить изменения игры.");
        const stateChanges = { ...gameStateChanges };
        // Изменение славы может затронуть отображение победителя. Передаём это вместе с исправленной позицией.
        if (playerChanges.gloryPoints !== undefined) stateChanges.gloryWinner = room.gameState.gloryWinner ?? null;
        await sendALL_roomUPD("adminEdit", { roomID,
            // Собираем только изменения от редактора, чтобы клиент обновил прежнюю комнату без повторной загрузки всей
            // карты.
            roomDelta: {
                gameState: { changes: stateChanges, unset: [] },
                players: [...playerPatches.values()],
                territories: territory ? [{ id: territory.id, changes: territoryChanges, unset: [] }]
                    : []
            },
            playerID: player ? n(player.id) : null, playerName: player?.name ?? null,
            territoryID: territory ? n(territory.id) : null,
            territoryOwner: territory ? territory.owner : null
        });
    });
}
