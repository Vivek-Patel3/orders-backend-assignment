const fs = require("fs");

const lines = ["order_id,customer_id,order_date,order_amount,status"];
for (let i = 1; i <= 10000; i++) {
  const amount = i % 100 === 0 ? "abc" : (Math.random() * 1000).toFixed(2);
  lines.push(`O${i},C${i % 500},2026-12-01T10:00:00Z,${amount},PAID`);
}
fs.writeFileSync("orders.csv", lines.join("\n"));