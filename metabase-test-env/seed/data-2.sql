-- 架空のデータ（在庫）。旧 2・新 2 の両方に同じものを入れる。スキーマ public 以外のテーブルも置く
CREATE TABLE warehouses (
  id integer PRIMARY KEY,
  name text NOT NULL,
  city text NOT NULL
);
CREATE SCHEMA inventory;
CREATE TABLE inventory.stock (
  id integer PRIMARY KEY,
  warehouse_id integer NOT NULL REFERENCES warehouses (id),
  sku text NOT NULL,
  quantity integer NOT NULL,
  counted_at timestamp NOT NULL
);

INSERT INTO warehouses
SELECT i, '倉庫' || i, (ARRAY['横浜', '名古屋', '神戸'])[i]
FROM generate_series(1, 3) AS i;
INSERT INTO inventory.stock
SELECT i, 1 + i % 3, 'SKU-' || lpad(i::text, 4, '0'), i % 37, TIMESTAMP '2025-06-01 09:00' + (i || ' hours')::interval
FROM generate_series(1, 200) AS i;
