-- Daily categorical/enum usage counters.
CREATE TABLE IF NOT EXISTS counts (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  value TEXT NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, metric, value)
);

-- Daily cumulative numeric usage totals (sum + observation count).
CREATE TABLE IF NOT EXISTS totals (
  day TEXT NOT NULL,
  metric TEXT NOT NULL,
  total INTEGER NOT NULL,
  n INTEGER NOT NULL,
  PRIMARY KEY (day, metric)
);
