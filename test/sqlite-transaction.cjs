// Match the synchronous transaction boundary used by SQLite Durable Objects.
// Keep transaction control outside the aggregate query and row counters.
function transactionSync(db) {
  return (run) => {
    db.exec('BEGIN');
    try {
      const value = run();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };
}
module.exports = { transactionSync };
