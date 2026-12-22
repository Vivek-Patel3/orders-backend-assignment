const { Storage } = require("@google-cloud/storage");
const crypto = require("crypto");

const storage = new Storage(); // finds your ADC automatically

async function uploadToGcs(filePath, originalName) {
  const destination = `orders/${crypto.randomUUID()}-${originalName}`;
  await storage.bucket(process.env.GCS_BUCKET).upload(filePath, { destination });
  return destination;
}

module.exports = { uploadToGcs };