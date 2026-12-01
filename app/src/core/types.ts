// Metabase の API が返す形のうち、この画面で使う部分だけを書いた型。
// 返ってくる JSON にはほかの項目も入っているが、書き換えに要らないものは扱わない。

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export interface Database {
  id: number;
  name: string;
  engine: string;
  details?: { host?: string; dbname?: string; db?: string } | null;
  is_sample?: boolean;
  is_audit?: boolean;
}

export interface Field {
  id: number;
  name: string;
  display_name?: string;
  base_type?: string;
  semantic_type?: string | null;
  fk_target_field_id?: number | null;
  nfc_path?: string[] | null;
  [key: string]: Json | undefined;
}

export interface Table {
  id: number;
  name: string;
  schema: string | null;
  display_name?: string;
  fields: Field[];
  [key: string]: Json | Field[] | undefined;
}

export interface DatabaseMetadata {
  id: number;
  name: string;
  engine: string;
  tables: Table[];
}

export interface Card {
  id: number;
  name: string;
  type?: string; // question / model / metric
  query_type?: string; // query / native
  database_id: number | null;
  table_id?: number | null;
  collection_id?: number | null;
  archived?: boolean;
  dataset_query: JsonObject;
  visualization_settings?: JsonObject | null;
  result_metadata?: JsonObject[] | null;
}

export interface DashboardCard {
  id: number;
  card_id: number | null;
  row: number;
  col: number;
  size_x: number;
  size_y: number;
  dashboard_tab_id?: number | null;
  parameter_mappings?: JsonObject[] | null;
  visualization_settings?: JsonObject | null;
  series?: { id: number }[] | null;
  inline_parameters?: Json;
  action_id?: number | null;
}

export interface DashboardTab {
  id: number;
  name: string;
}

export interface Dashboard {
  id: number;
  name: string;
  archived?: boolean;
  parameters?: JsonObject[] | null;
  dashcards?: DashboardCard[] | null;
  tabs?: DashboardTab[] | null;
}

// データの権限の表（GET /api/permissions/graph）
export interface PermissionGraph {
  revision: number;
  groups: Record<string, Record<string, JsonObject>>;
}

export interface PermissionGroup {
  id: number;
  name: string;
  magic_group_type?: string | null;
}

// 質問を 1 回実行した結果
export interface RunResult {
  status: string; // completed / failed / error
  rowCount: number;
  error?: string;
}
