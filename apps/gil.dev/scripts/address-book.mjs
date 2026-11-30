import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { keyId, submissionMetadata } from "../src/lib/address-book.mjs";

async function exportAddresses(queryFile, outputFile, keyFiles) {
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

  const batches = JSON.parse(await readFile(queryFile, "utf8"));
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

  await writeFile(outputFile, JSON.stringify(addresses, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  console.log(`Exported ${addresses.length} address submissions.`);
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
    await exportAddresses(queryFile, outputFile, keyFiles);
  } else {
    throw new Error("Usage: address-book.mjs keygen PRIVATE_KEY | invite | export D1_JSON OUTPUT PRIVATE_KEY [PRIVATE_KEY ...]");
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
