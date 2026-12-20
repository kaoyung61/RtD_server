// Чтение и запись строк в Supabase. Здесь выполняются запросы к базе, где данные остаются после остановки
// сервера.
// Подключаем чтение настроек окружения из dotenv.
import dotenv from "dotenv";
// Подключение обслуживает все комнаты. Адрес и ключ берём из настроек машины, где запущен сервер.
import { createClient } from "@supabase/supabase-js";

dotenv.config();

// При старте подключения ещё нет. Создадим его при первом обращении к данным.
let db = null;

// При первом обращении создаёт подключение к Supabase. Возвращает один и тот же клиент для следующих запросов.
function getDatabaseClient() {
    // Повторные запросы игроков используют уже открытое подключение.
    if (db) return db;
    // Без адреса и ключа нельзя прочитать сохранённые партии. Сообщаем об этом до первой попытки чтения.
    const url = process.env.SUPABASE_URL;
    // Ключ из окружения нужен серверу для обращения к Supabase. В игру его не пересылаем.
    const key = process.env.SUPABASE_KEY;
    if (!url || !key) throw new Error("Supabase configuration is missing SUPABASE_URL or SUPABASE_KEY.");
    // Оставляем готовый клиент базы для следующих обращений.
    db = createClient(url, key);
    return db;
}

// Для поиска по одному полю возвращает одну строку с выбранными столбцами или null при ошибке.
export async function readDatabaseObject(
    // Таблица задаёт вид записи, например комнату. Столбец и значение определяют, какую запись ищем, а последний
    // параметр позволяет получить только нужные поля.
    table,
    searchColumn,
    searchValue,
    resultColumns = "*"
) {

    // Запрашиваем одну подходящую запись. Для проверки одного свойства не нужно пересылать весь объект.
    try {
        const { data, error } = await getDatabaseClient()
            .from(table)
            .select(resultColumns)
            .eq(searchColumn, searchValue)
            // Ждём ровно одну строку. Отсутствие результата или несколько строк приведут к ошибке.
            .single();
        // При отказе базы оставляем причину в журнале. Вызывающий код получает признак отсутствия данных.
        if (error) {
            console.error(`[DB] Read failed for ${table}: ${error.message}`);
            return null;
        }
        // Успешный ответ содержит запрошенные поля записи.
        return data;
    // При обрыве связи не пытаемся читать поля из несуществующего ответа.
    } catch (error) {
        console.error(`[DB] Read failed for ${table}:`, error?.message ?? error);
        return null;
    }

}

// Когда нужно одно поле, возвращает его значение из найденной строки или null.
export async function readDatabaseValue(
    // Для одного значения нужно знать и по какому полю искать запись, и какое имя имеет нужное свойство.
    table,
    searchColumn,
    searchValue,
    resultColumn
) {

    // Запрашиваем только это свойство, чтобы ради одного значения не загружать остальные данные игрока или
    // комнаты.
    const data = await readDatabaseObject(
        table,
        searchColumn,
        searchValue,
        resultColumn
    );

    // Ноль и пустая строка могут быть настоящими значениями. Отсутствие записи обозначаем отдельно.
    return data ? data[resultColumn] : null;

}

// При сохранении меняет указанные поля одной строки. Возвращает обновлённую запись или объект с описанием
// ошибки.
export async function writeDatabaseObject(
    // Условие поиска ограничивает правку нужной записью. В последнем аргументе передаются только изменяемые поля.
    table,
    searchColumn,
    searchValue,
    values
) {

    // Запрашиваем запись после изменения. По ней можно проверить, что база приняла обновление именно для одной
    // записи.
    try {
        const { data, error } = await getDatabaseClient()
            .from(table)
            .update(values)
            .eq(searchColumn, searchValue)
            .select()
            .single();
        // Если база вернула ошибку, вместо строки дальше будет объект с описанием этой ошибки.
        if (error) {
            // Код ошибки нужен вызывающей функции, чтобы отличить отказ базы от сохранённых данных.
            console.error(`[DB] Update failed for ${table}.${searchColumn}:`, error);
            return { databaseError: error.message, databaseErrorCode: error.code };
        }
        // При успехе отдаём фактическое состояние после записи.
        return data;
    // Сбой соединения тоже передаём как ошибку сохранения, чтобы его можно было обработать тем же способом.
    } catch (error) {
        console.error(`[DB] Update failed for ${table}.${searchColumn}:`, error);
        return { databaseError: error?.message ?? String(error), databaseErrorCode: error?.code };
    }

}

// При изменении одного поля передаёт его в общую функцию записи. Возвращает запись или сведения об ошибке.
export async function writeDatabaseValue(
    // Для точечной правки нужны адрес записи и новое значение одного поля. Остальные настройки останутся
    // прежними.
    table,
    searchColumn,
    searchValue,
    resultColumn,
    resultValue
) {

    // Имя изменяемого поля приходит от вызывающей функции. Собираем из него обновление для общего механизма
    // сохранения.
    return await writeDatabaseObject(
        table,
        searchColumn,
        searchValue,
        {
            [resultColumn]: resultValue
        }
    );

}

// При создании записи возвращает добавленную строку, отметку duplicate при повторе или null при другой
// ошибке.
export async function insertDatabaseObject(
    // При создании записи ещё нет номера для поиска. Передаём таблицу и исходные данные.
    table,
    values
) {

    // Просим вернуть созданную запись вместе с назначенным базой номером. Он нужен для дальнейших обращений.
    try {
        const { data, error } = await getDatabaseClient()
            .from(table)
            .insert(values)
            .select()
            .single();
        // Не выдаём исходные данные за зарегистрированную запись, если база их не приняла.
        if (error) {
            console.error(`[DB] Insert failed for ${table}:`, { message: error.message, code: error.code, details: error.details, hint: error.hint });
            // Код 23505 означает повтор уникального значения. Возвращаем понятную вызывающему коду отметку duplicate.
            if (error.code === "23505") return { databaseError: "duplicate" };
            return null;
        }
        // Возвращённая запись уже содержит значения, назначенные при создании.
        return data;
    // Ошибка связи оставляет создание неподтверждённым. Подробности остаются на сервере.
    } catch (error) {
        console.error(`[DB] Insert failed for ${table}:`, { message: error?.message ?? String(error), code: error?.code, details: error?.details, hint: error?.hint });
        return null;
    }

}

// При отмене создания или удалении записи стирает подходящие строки. Возвращает true, если база не сообщила
// об ошибке.
export async function deleteDatabaseObject(table, searchColumn, searchValue) {
    // Ограничиваем удаление значением указанного поля, чтобы оно не коснулось других записей.
    try {
        const { error } = await getDatabaseClient()
            .from(table)
            .delete()
            .eq(searchColumn, searchValue);
        // При отказе базы сообщаем о неудаче и сохраняем причину в журнале сервера.
        if (error) {
            console.error(`[DB] Delete failed for ${table}.${searchColumn}:`, error.message);
            return false;
        }
        // Запрос завершился без ошибки. Сколько строк совпало с условием, здесь не проверяется.
        return true;
    // Обрыв связи не даёт подтвердить удаление.
    } catch (error) {
        console.error(`[DB] Delete failed for ${table}.${searchColumn}:`, error?.message ?? error);
        return false;
    }
}


// При запуске читает всю таблицу. Возвращает список строк либо null при ошибке.
export async function readDatabaseTable(tableName) {
    // При запуске сервер загружает таблицу целиком, чтобы дальше искать игроков, комнаты и карты в памяти.
    try {
        const { data, error } = await getDatabaseClient().from(tableName).select("*");
        // Ошибку чтения важно отличать от пустой таблицы. Иначе сохранённые комнаты могли бы показаться пропавшими.
        if (error) {
            console.error(`[DB] Read failed for ${tableName}:`, error.message);
            return null;
        }
        // Даже пустой список означает, что запрос прошёл успешно.
        return data;
    // При сбое подключения загрузчик увидит, что данные не получены.
    } catch (error) {
        console.error(`[DB] Read failed for ${tableName}:`, error?.message ?? error);
        return null;
    }
}
