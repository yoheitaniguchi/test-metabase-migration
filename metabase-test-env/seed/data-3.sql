-- 架空のデータ（人事）。旧 3・新 3 の両方に同じものを入れる
CREATE TABLE departments (
  id integer PRIMARY KEY,
  name text NOT NULL
);
CREATE TABLE employees (
  id integer PRIMARY KEY,
  department_id integer NOT NULL REFERENCES departments (id),
  name text NOT NULL,
  joined_on date NOT NULL,
  salary integer NOT NULL
);

INSERT INTO departments
SELECT i, (ARRAY['営業部', '開発部', '総務部', '経理部'])[i]
FROM generate_series(1, 4) AS i;
INSERT INTO employees
SELECT i, 1 + i % 4, '社員' || i, DATE '2015-04-01' + (i * 30), 3000000 + 10000 * (i % 50)
FROM generate_series(1, 80) AS i;
