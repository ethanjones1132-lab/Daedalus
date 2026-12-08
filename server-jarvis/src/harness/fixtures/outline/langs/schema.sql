CREATE TABLE tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL
);

CREATE VIEW open_tasks AS SELECT id, title FROM tasks;

CREATE FUNCTION task_count() RETURNS INTEGER AS $$
  SELECT COUNT(*) FROM tasks;
$$ LANGUAGE SQL;

CREATE INDEX tasks_title_idx ON tasks(title);
