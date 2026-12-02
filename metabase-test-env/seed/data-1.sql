-- 架空のデータ（販売）。旧 1・新 1 の両方に同じものを入れる（付け替え前後で行数を比べられるように）
CREATE TABLE customers (
  id integer PRIMARY KEY,
  name text NOT NULL,
  prefecture text NOT NULL,
  created_at date NOT NULL
);
CREATE TABLE products (
  id integer PRIMARY KEY,
  name text NOT NULL,
  category text NOT NULL,
  price integer NOT NULL
);
CREATE TABLE orders (
  id integer PRIMARY KEY,
  customer_id integer NOT NULL REFERENCES customers (id),
  product_id integer NOT NULL REFERENCES products (id),
  quantity integer NOT NULL,
  ordered_at date NOT NULL
);
-- 短い名前のテーブル（ORDER BY などとの取り違えの確認用）
CREATE TABLE "order" (
  id integer PRIMARY KEY,
  note text
);

INSERT INTO customers
SELECT i, '顧客' || i, (ARRAY['東京都', '大阪府', '福岡県', '北海道'])[1 + i % 4], DATE '2025-01-01' + i
FROM generate_series(1, 50) AS i;
INSERT INTO products
SELECT i, '商品' || i, (ARRAY['文具', '家具', '家電'])[1 + i % 3], 100 * i
FROM generate_series(1, 20) AS i;
INSERT INTO orders
SELECT i, 1 + i % 50, 1 + i % 20, 1 + i % 5, DATE '2025-04-01' + (i % 300)
FROM generate_series(1, 500) AS i;
INSERT INTO "order"
SELECT i, 'メモ' || i
FROM generate_series(1, 3) AS i;
