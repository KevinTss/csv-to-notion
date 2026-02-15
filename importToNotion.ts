import "dotenv/config";
import fs from "fs";
import { parse } from "csv-parse";
import { Client } from "@notionhq/client";
import type { BlockObjectRequest } from "@notionhq/client/build/src/api-endpoints";

type CsvRow = {
  Name: string;
  Date: string;
  Category: string;
  Contact: string;
  Content: string;
};

// Set to a number (e.g. 5) to process only the first N rows, or null to process all rows.
const MAX_ROWS_TO_PROCESS: number | null = 1;

function getRequiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

function getEnv(name: string, defaultValue: string): string {
  return process.env[name] ?? defaultValue;
}

const NOTION_TOKEN = getRequiredEnv("NOTION_TOKEN");
const NOTION_CONTACTS_DB_ID = getRequiredEnv("NOTION_CONTACTS_DB_ID");
const NOTION_NOTES_DB_ID = getRequiredEnv("NOTION_NOTES_DB_ID");

const CSV_PATH = getEnv("CSV_PATH", "import-notes.csv");
const CONTACT_PROPERTY_NAME = getEnv("NOTION_NOTES_CONTACT_PROPERTY", "Contacts");
const NOTES_DATE_PROPERTY_NAME = getEnv("NOTION_NOTES_DATE_PROPERTY", "Date");
const NOTES_CATEGORY_PROPERTY_NAME = getEnv(
  "NOTION_NOTES_CATEGORY_PROPERTY",
  "Category"
);

const notion = new Client({ auth: NOTION_TOKEN });

function chunkText(text: string, maxLength = 2000): string[] {
  if (text.length <= maxLength) return [text];

  const chunks: string[] = [];
  let current = 0;

  while (current < text.length) {
    chunks.push(text.slice(current, current + maxLength));
    current += maxLength;
  }

  return chunks;
}

function markdownToBlocks(markdown: string): BlockObjectRequest[] {
  const lines = markdown.split(/\r?\n/);
  const blocks: BlockObjectRequest[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/\r$/, "");
    const trimmed = line.trim();

    if (!trimmed) {
      continue;
    }

    if (line.startsWith("### ")) {
      const headingText = line.slice(4).trim();
      if (!headingText) continue;

      const headingChunks = chunkText(headingText);
      blocks.push({
        object: "block",
        type: "heading_3",
        heading_3: {
          rich_text: headingChunks.map((chunk) => ({
            type: "text",
            text: { content: chunk },
          })),
        },
      });
    } else {
      const paragraphChunks = chunkText(line);
      blocks.push({
        object: "block",
        type: "paragraph",
        paragraph: {
          rich_text: paragraphChunks.map((chunk) => ({
            type: "text",
            text: { content: chunk },
          })),
        },
      });
    }
  }

  return blocks;
}

async function getTitlePropertyName(databaseId: string): Promise<string> {
  const database = await notion.databases.retrieve({
    database_id: databaseId,
  });

  const properties = (database as { properties: Record<string, { type: string }> })
    .properties;
  for (const [name, property] of Object.entries(properties)) {
    if (property.type === "title") {
      return name;
    }
  }

  throw new Error(`No title property found in database ${databaseId}`);
}

async function readCsv(filePath: string): Promise<CsvRow[]> {
  return new Promise((resolve, reject) => {
    const rows: CsvRow[] = [];

    fs.createReadStream(filePath)
      .pipe(
        parse({
          columns: true,
          bom: true,
          relax_quotes: true,
          skip_empty_lines: true,
          trim: false,
        })
      )
      .on("data", (record: Record<string, string>) => {
        rows.push({
          Name: String(record.Name ?? "").trim(),
          Date: String(record.Date ?? "").trim(),
          Category: String(record.Category ?? "").trim(),
          Contact: String(record.Contact ?? "").trim(),
          Content: String(record.Content ?? ""),
        });
      })
      .on("end", () => resolve(rows))
      .on("error", reject);
  });
}

function getFirstPageId(
  queryResult: Awaited<ReturnType<typeof notion.databases.query>>
): string | null {
  const first = queryResult.results[0];
  if (!first) return null;
  if ((first as any).object === "page") {
    return (first as any).id;
  }
  return null;
}

async function findContact(
  email: string,
  contactsTitlePropertyName: string
): Promise<string | null> {
  const existing = await notion.databases.query({
    database_id: NOTION_CONTACTS_DB_ID,
    filter: {
      property: contactsTitlePropertyName,
      title: {
        equals: email,
      },
    },
    page_size: 1,
  });

  const existingId = getFirstPageId(existing);
  if (existingId) {
    return existingId;
  }

  return null;
}

async function createNotePage(params: {
  row: CsvRow;
  noteTitlePropertyName: string;
  contactPageId: string | null;
  blocks: BlockObjectRequest[];
}): Promise<string> {
  const { row, noteTitlePropertyName, contactPageId, blocks } = params;

  const initialChildren = blocks.slice(0, 100);
  const remaining = blocks.slice(100);

  const properties: Record<string, any> = {
    [noteTitlePropertyName]: {
      title: [
        {
          type: "text",
          text: { content: row.Name || "Untitled" },
        },
      ],
    },
    [CONTACT_PROPERTY_NAME]: {
      relation: contactPageId ? [{ id: contactPageId }] : [],
    },
  };

  if (row.Date) {
    properties[NOTES_DATE_PROPERTY_NAME] = {
      date: {
        start: row.Date,
      },
    };
  }

  if (row.Category) {
    properties[NOTES_CATEGORY_PROPERTY_NAME] = {
      multi_select: [{ name: row.Category }],
    };
  }

  const created = await notion.pages.create({
    parent: { database_id: NOTION_NOTES_DB_ID },
    properties,
    children: initialChildren,
  });

  for (let i = 0; i < remaining.length; i += 100) {
    const chunk = remaining.slice(i, i + 100);
    await notion.blocks.children.append({
      block_id: created.id,
      children: chunk,
    });
  }

  return created.id;
}

async function main() {
  const csvPath = process.argv[2] ?? CSV_PATH;

  if (!fs.existsSync(csvPath)) {
    throw new Error(`CSV file not found: ${csvPath}`);
  }

  console.log(`Reading CSV: ${csvPath}`);
  const rows = await readCsv(csvPath);
  console.log(`Loaded ${rows.length} row(s)`);

  if (rows.length === 0) {
    console.log("No rows to import. Exiting.");
    return;
  }

  const rowsToProcess =
    typeof MAX_ROWS_TO_PROCESS === "number" && MAX_ROWS_TO_PROCESS >= 0
      ? rows.slice(0, MAX_ROWS_TO_PROCESS)
      : rows;
  console.log(`Processing ${rowsToProcess.length} row(s)`);

  const contactsTitlePropertyName = await getTitlePropertyName(
    NOTION_CONTACTS_DB_ID
  );
  const notesTitlePropertyName = await getTitlePropertyName(NOTION_NOTES_DB_ID);

  let successCount = 0;
  let failureCount = 0;

  for (let i = 0; i < rowsToProcess.length; i += 1) {
    const row = rowsToProcess[i];
    const rowNumber = i + 1;

    try {
      if (!row.Contact) {
        throw new Error("Missing Contact email");
      }

      if (!row.Name) {
        throw new Error("Missing Name");
      }

      console.log(`[${rowNumber}/${rowsToProcess.length}] Processing: ${row.Name}`);

      const contactPageId = await findContact(row.Contact, contactsTitlePropertyName);
      if (!contactPageId) {
        console.log("Missing contact in Contacts DB, continuing without relation:", row.Contact);
      }

      const blocks = markdownToBlocks(row.Content);

      const notePageId = await createNotePage({
        row,
        noteTitlePropertyName: notesTitlePropertyName,
        contactPageId,
        blocks,
      });

      console.log(
        `[${rowNumber}/${rowsToProcess.length}] Imported note '${row.Name}' (${notePageId})`
      );
      successCount += 1;
    } catch (error) {
      failureCount += 1;
      console.error(
        `[${rowNumber}/${rowsToProcess.length}] Failed to import '${row.Name || "(unnamed)"}':`,
        error
      );
    }
  }

  console.log(
    `Done. Success: ${successCount}, Failed: ${failureCount}, Total processed: ${rowsToProcess.length}, CSV rows: ${rows.length}`
  );
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exitCode = 1;
});
