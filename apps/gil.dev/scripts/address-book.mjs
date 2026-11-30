import { execFile } from "node:child_process";
import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { open, readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { addressFields, keyId, submissionMetadata } from "../src/lib/address-book.mjs";

async function decryptAddresses(queryJson, keyFiles) {
  const privateKeys = new Map();
  for (const keyFile of keyFiles) {
    const key = createPrivateKey(await readFile(keyFile, "utf8"));
    const publicKey = createPublicKey(key).export({ type: "spki", format: "der" });
    const privateKey = await crypto.subtle.importKey(
      "pkcs8", key.export({ type: "pkcs8", format: "der" }),
      { name: "RSA-OAEP", hash: "SHA-256" }, false, ["unwrapKey"],
    );
    privateKeys.set(await keyId(publicKey), privateKey);
  }

  const batches = JSON.parse(queryJson);
  if (!Array.isArray(batches) || !batches.length ||
      batches.some((batch) => batch.success !== true || !Array.isArray(batch.results))) {
    throw new Error("Expected a successful Wrangler D1 JSON query result.");
  }

  const addresses = [];
  for (const row of batches.flatMap(({ results }) => results)) {
    const privateKey = privateKeys.get(row.key_id);
    if (!privateKey) throw new Error(`Missing private key for fingerprint ${row.key_id}.`);
    const dataKey = await crypto.subtle.unwrapKey(
      "raw", Buffer.from(row.wrapped_key, "base64"), privateKey, "RSA-OAEP", "AES-GCM", false, ["decrypt"],
    );
    const plaintext = await crypto.subtle.decrypt({
      name: "AES-GCM",
      iv: Buffer.from(row.iv, "base64"),
      additionalData: submissionMetadata(row),
    }, dataKey, Buffer.from(row.ciphertext, "base64"));
    addresses.push({
      id: row.id,
      submittedAt: row.submitted_at,
      ...JSON.parse(new TextDecoder().decode(plaintext)),
    });
  }

  return addresses;
}

function csvCell(value = "") {
  // Quoting alone does not stop spreadsheet apps from evaluating formulas.
  const text = /^\s*[=+@-]/u.test(value) ? `'${value}` : value;
  return `"${text.replaceAll('"', '""')}"`;
}

function addressesCsv(addresses) {
  const columns = [...Object.keys(addressFields), "id", "submittedAt"];
  const rows = addresses.map((address) => columns.map((column) => csvCell(address[column])).join(","));
  return [columns.join(","), ...rows, ""].join("\r\n");
}

function vcardText(text = "") {
  return text.replaceAll("\\", "\\\\").replace(/\r\n|\r|\n/g, "\\n")
    .replaceAll(";", "\\;").replaceAll(",", "\\,");
}

function foldVcardLine(line) {
  let result = "";
  let bytes = 0;
  for (const character of line) {
    const size = Buffer.byteLength(character);
    if (bytes + size > 75) {
      result += "\r\n ";
      bytes = 1;
    }
    result += character;
    bytes += size;
  }
  return result;
}

function addressesVcf(addresses) {
  return addresses.map(({ id, name, email, address1, address2, city, region, postalCode, country }) => {
    const street = [address1, address2].filter(Boolean).map(vcardText).join(",");
    const address = ["", "", street, ...[city, region, postalCode, country].map(vcardText)].join(";");
    const lines = ["BEGIN:VCARD", "VERSION:4.0", `FN:${vcardText(name)}`, `UID:urn:uuid:${id}`, `ADR:${address}`];
    if (email) lines.push(`EMAIL:${vcardText(email)}`);
    return [...lines, "END:VCARD", ""].map(foldVcardLine).join("\r\n");
  }).join("");
}

async function writeExports(files) {
  const created = [];
  try {
    for (const [filename, contents] of files) {
      const file = await open(filename, "wx", 0o600);
      created.push(filename);
      try {
        await file.writeFile(contents);
      } finally {
        await file.close();
      }
    }
  } catch (error) {
    await Promise.allSettled(created.map((filename) => unlink(filename)));
    throw error;
  }
}

const [command, ...args] = process.argv.slice(2);
try {
  if (command === "keygen" && args.length === 1) {
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 3072,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "der" },
    });
    await writeFile(args[0], privateKey, { flag: "wx", mode: 0o600 });
    console.log(publicKey.toString("base64"));
  } else if (command === "invite" && args.length === 0) {
    console.log(randomBytes(32).toString("base64url"));
  } else if (command === "export" && args.length >= 3) {
    const [queryFile, outputFile, ...keyFiles] = args;
    const addresses = await decryptAddresses(await readFile(queryFile, "utf8"), keyFiles);
    await writeFile(outputFile, JSON.stringify(addresses, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    console.log(`Exported ${addresses.length} address submissions to ${resolve(outputFile)}`);
  } else if (command === "export-remote") {
    const timestamp = new Date().toISOString().replaceAll(":", "-");
    const [outputFile = join(homedir(), "Downloads", `gil-addresses-${timestamp}.json`), ...keyFiles] = args;
    const privateKeys = keyFiles.length > 0
      ? keyFiles
      : [join(homedir(), ".config", "gil-dev", "address-book", "private.pem")];
    const { stdout } = await promisify(execFile)("pnpm", [
      "exec", "wrangler", "d1", "execute", "ADDRESS_BOOK", "--config", "wrangler.jsonc", "--remote", "--json",
      "--command", "SELECT * FROM address_submissions ORDER BY submitted_at, id",
    ], { cwd: new URL("../", import.meta.url), maxBuffer: 16 * 1024 * 1024 });
    const addresses = await decryptAddresses(stdout, privateKeys);
    const basename = outputFile.replace(/\.json$/i, "");
    const files = [
      [outputFile, JSON.stringify(addresses, null, 2) + "\n"],
      [`${basename}.csv`, addressesCsv(addresses)],
      [`${basename}.vcf`, addressesVcf(addresses)],
    ];
    await writeExports(files);
    console.log(`Exported ${addresses.length} address submissions:`);
    for (const [filename] of files) console.log(resolve(filename));
  } else {
    throw new Error("Usage: address-book.mjs keygen PRIVATE_KEY | invite | export D1_JSON OUTPUT PRIVATE_KEY [PRIVATE_KEY ...] | export-remote [OUTPUT [PRIVATE_KEY ...]]");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
