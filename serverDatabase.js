import dotenv from "dotenv";
import { createClient } from "@supabase/supabase-js";

dotenv.config();

let db = null;

function getDatabaseClient() {
    if (db) return db;
    const url = process.env.SUPABASE_URL;
    const key = process.env.SUPABASE_KEY;
    if (!url || !key) throw new Error("Supabase configuration is missing SUPABASE_URL or SUPABASE_KEY.");
    db = createClient(url, key);
    return db;
}

export async function readDatabaseObject(
    table,
    searchColumn,
    searchValue,
    resultColumns = "*"
) {

    try {
        const { data, error } = await getDatabaseClient()
            .from(table)
            .select(resultColumns)
            .eq(searchColumn, searchValue)
            .single();
        if (error) {
            console.error(`[DB] Read failed for ${table}: ${error.message}`);
            return null;
        }
        return data;
    } catch (error) {
        console.error(`[DB] Read failed for ${table}:`, error?.message ?? error);
        return null;
    }

}

export async function readDatabaseValue(
    table,
    searchColumn,
    searchValue,
    resultColumn
) {

    const data = await readDatabaseObject(
        table,
        searchColumn,
        searchValue,
        resultColumn
    );

    return data ? data[resultColumn] : null;

}

export async function writeDatabaseObject(
    table,
    searchColumn,
    searchValue,
    values
) {

    try {
        const { data, error } = await getDatabaseClient()
            .from(table)
            .update(values)
            .eq(searchColumn, searchValue)
            .select()
            .single();
        if (error) {
            console.error(`[DB] Update failed for ${table}.${searchColumn}:`, error);
            return { databaseError: error.message, databaseErrorCode: error.code };
        }
        return data;
    } catch (error) {
        console.error(`[DB] Update failed for ${table}.${searchColumn}:`, error);
        return { databaseError: error?.message ?? String(error), databaseErrorCode: error?.code };
    }

}

export async function writeDatabaseValue(
    table,
    searchColumn,
    searchValue,
    resultColumn,
    resultValue
) {

    return await writeDatabaseObject(
        table,
        searchColumn,
        searchValue,
        {
            [resultColumn]: resultValue
        }
    );

}

export async function insertDatabaseObject(
    table,
    values
) {

    try {
        const { data, error } = await getDatabaseClient()
            .from(table)
            .insert(values)
            .select()
            .single();
        if (error) {
            console.error(`[DB] Insert failed for ${table}:`, { message: error.message, code: error.code, details: error.details, hint: error.hint });
            if (error.code === "23505") return { databaseError: "duplicate" };
            return null;
        }
        return data;
    } catch (error) {
        console.error(`[DB] Insert failed for ${table}:`, { message: error?.message ?? String(error), code: error?.code, details: error?.details, hint: error?.hint });
        return null;
    }

}

export async function deleteDatabaseObject(table, searchColumn, searchValue) {
    try {
        const { error } = await getDatabaseClient()
            .from(table)
            .delete()
            .eq(searchColumn, searchValue);
        if (error) {
            console.error(`[DB] Delete failed for ${table}.${searchColumn}:`, error.message);
            return false;
        }
        return true;
    } catch (error) {
        console.error(`[DB] Delete failed for ${table}.${searchColumn}:`, error?.message ?? error);
        return false;
    }
}


export async function readDatabaseTable(tableName) {
    try {
        const { data, error } = await getDatabaseClient().from(tableName).select("*");
        if (error) {
            console.error(`[DB] Read failed for ${tableName}:`, error.message);
            return null;
        }
        return data;
    } catch (error) {
        console.error(`[DB] Read failed for ${tableName}:`, error?.message ?? error);
        return null;
    }
}
