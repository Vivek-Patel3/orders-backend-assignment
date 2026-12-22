const express = require("express");
const multer = require("multer");

const app = express();
const upload = multer({ dest: "uploads/" }); // saves the file to disk
const fs = require("fs");
const { parse } = require("csv-parse");
const { isValid } = require("./validate");
const { insertBatch } = require("./db");
const { uploadToGcs } = require("./storage");

app.post("/upload-orders", upload.single("file"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No file uploaded" });

  let valid = 0, invalid = 0, inserted = 0, batch = [];
  try {
    console.log("Upload to GCS started");
    const gcsObject = await uploadToGcs(req.file.path, req.file.originalname);
    console.log("Upload to GCS finished:", gcsObject);

    const rows = fs.createReadStream(req.file.path).pipe(
      parse({ columns: true, trim: true, skip_empty_lines: true, relax_column_count: true })
    );

    for await (const row of rows) { // one row at a time
      if (isValid(row)) {
        valid++;
        batch.push(row);
        if (batch.length === 1000) {
          inserted += await insertBatch(batch);
          batch = [];
        }
      }
      else {
        invalid++;
        console.log("Rejected:", row.order_id);
      }
    }

    if (batch.length) inserted += await insertBatch(batch);
    res.json({ valid, invalid, inserted, gcsObject });

  } catch (err) {
    console.error("Processing failed:", err.message);
    res.status(500).json({ error: "Processing failed", inserted });
  }
});

app.listen(3000, () => console.log("Server on http://localhost:3000"));