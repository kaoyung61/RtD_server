// Выбор доступных позиций при расстановке. Номер территории связывает её положение на карте с владельцем в
// комнате.
// Подключаем данные в памяти сервера из ./serverMemory.js.
import { mapsDB } from "../serverMemory.js";

// Перед сравнением номеров возвращает значение в виде числа.
const n = value => Number(value);

// Для расстановки находит карту по имени или номеру и возвращает её либо undefined.
export function mapForRoom(room) {
    // В комнате может храниться имя карты или её номер. В обоих случаях расставлять фигуры нужно по одной схеме
    // соседства.
    return [...mapsDB.values()].find(map => String(map.name) === String(room.map)
        || String(map.id) === String(room.map));
}

// На каждом этапе расстановки возвращает номера территорий, доступных указанному игроку.
export function setupTargetsForRoom(room, playerID) {
    // На каждом шаге расстановки своя проверка допустимых мест.
    const stage = room.gameState.setup.stage;
    // Когда делим землю, можно выбрать любой свободный участок. Выдаём номера по порядку, чтобы подсказки у
    // игроков совпадали.
    if (stage === "territories") return room.territoriesState
        .filter(territory => n(territory.owner) === 0)
        .map(territory => n(territory.id)).sort((a, b) => a - b);
    // Командиры начинают игру только на земле своего игрока.
    if (stage === "generals" || stage === "bosses") {
        return room.territoriesState.filter(territory => n(territory.owner) === n(playerID))
            .map(territory => n(territory.id));
    }

    // Из карты узнаём, какие участки граничат, а из комнаты берём текущих хозяев.
    const map = mapForRoom(room);
    const mapTerritories = map?.territories ?? map?.territory ?? [];
    // Собираем номера владений в одно множество. Дальше для каждого соседа будем спрашивать, наш ли он.
    const ownedIDs = new Set(room.territoriesState
        .filter(territory => n(territory.owner) === n(playerID))
        .map(territory => n(territory.id)));
    // Без исходных владений или связей карты нельзя найти места для расширения.
    if (!ownedIDs.size || !mapTerritories.length) return [];

    // При расширении стартовых владений возвращает соседей указанной территории в виде чисел.
    const neighborsOf = territoryID => {
        // В разных записях карт соседние участки указаны под разными именами. Приводим их номера к одному виду для
        // сравнения.
        const mapTerritory = mapTerritories.find(item => n(item.id) === n(territoryID));
        return (mapTerritory?.neighbors ?? mapTerritory?.near ?? []).map(n);
    };
    // Пока расстановка продолжается, расширяться можно только на свободную землю.
    const freeNeighbors = room.territoriesState.filter(territory => {
        if (n(territory.owner) !== 0) return false;
        // Смотрим от свободного участка к владениям игрока. Достаточно одной общей границы.
        const territoryID = n(territory.id);
        if (neighborsOf(territoryID).some(neighborID => ownedIDs.has(neighborID))) return true;
        // Проверяем также обратное направление. На некоторых картах связь указана лишь с одной стороны.
        return [...ownedIDs].some(ownedID => neighborsOf(ownedID).includes(territoryID));
    // Для подсветки на карте нужны номера участков в устойчивом порядке.
    }).map(territory => n(territory.id)).sort((a, b) => a - b);

    // Объединяем уже свои участки и свободные по соседству. Общий сосед двух владений должен предлагаться один
    // раз.
    const ownedTerritoryIDs = [...ownedIDs];
    // Starting bandits can reinforce owned territory or expand to a free neighbor.
    return [...new Set([...ownedTerritoryIDs, ...freeNeighbors])].sort((a, b) => a - b);
}
