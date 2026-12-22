function isValid(row) {
  return Boolean(row.order_id) &&
    Boolean(row.customer_id) &&
    !Number.isNaN(Date.parse(row.order_date)) &&
    /^\d+(\.\d{1,2})?$/.test(row.order_amount) && // also rejects empty
    ["PENDING", "PAID", "CANCELLED"].includes(row.status);
}

module.exports = { isValid };