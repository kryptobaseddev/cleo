//! SQL: schema objects, constraints, what they use, and migrations.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;
use nexus_core::{FileStatus, SqlFacts, SqlObject};

const SCHEMA: &str = r#"-- a ; in a comment splits nothing
CREATE TABLE IF NOT EXISTS "members" (
  id INTEGER PRIMARY KEY,
  mail TEXT NOT NULL UNIQUE,
  note TEXT DEFAULT 'a;b',
  age INTEGER CHECK (age >= 0)
);
/* block;
   comment */
CREATE TABLE shop.orders (
  id INTEGER NOT NULL,
  member_id INTEGER NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  title VARCHAR(20),
  CONSTRAINT orders_pk PRIMARY KEY (id),
  CONSTRAINT orders_title UNIQUE (member_id, title),
  CHECK (length(title) > 0),
  FOREIGN KEY (title, id) REFERENCES shop.titles (name, id)
);
CREATE UNIQUE INDEX idx_orders ON orders (member_id DESC, title, lower(title));
CREATE VIEW latest AS
  WITH top AS (SELECT * FROM orders)
  SELECT p.id, EXTRACT(year FROM day) FROM top p, members m JOIN regions ON m.a IS DISTINCT FROM p.b;
CREATE TRIGGER orders_log AFTER UPDATE OF title ON orders
BEGIN
  INSERT INTO log(id, state) VALUES (new.id, CASE WHEN new.title IS NULL THEN 'x' ELSE 'y' END);
  UPDATE members SET age = age WHERE id = new.member_id;
END;
CREATE VIRTUAL TABLE orders_fts USING fts5(title, body, content='orders');
CREATE TRIGGER members AFTER DELETE ON members BEGIN DELETE FROM orders WHERE member_id = old.id; END;
INSERT INTO members(id) VALUES (1);
"#;

fn sql(source: &str) -> (FileStatus, Option<String>, SqlFacts) {
    let file = read("db/schema.sql", source);
    assert_eq!(file.partly_read, file.status == FileStatus::Unsupported);
    let sql = facts(&file).sql.clone().unwrap();
    (file.status, file.reason, sql)
}

fn object<'s>(facts: &'s SqlFacts, part: &str) -> &'s SqlObject {
    facts.objects.iter().find(|one| one.part == part).unwrap()
}

/// References as `source: target (reason)`.
fn references(facts: &SqlFacts) -> Vec<String> {
    facts
        .references
        .iter()
        .map(|one| {
            let source = one
                .source
                .map_or("file", |at| facts.objects[at as usize].part.as_str());
            let mark = if one.queries { " queries" } else { "" };
            format!("{source}{mark}: {} ({})", one.target, one.reason)
        })
        .collect()
}

#[test]
fn objects_have_a_kind_a_place_and_columns() {
    let (status, reason, facts) = sql(SCHEMA);
    assert_eq!((status, reason), (FileStatus::Analyzed, None));
    let parts: Vec<&str> = facts.objects.iter().map(|one| one.part.as_str()).collect();
    assert_eq!(
        parts,
        [
            "table:members",
            "table:orders",
            "index:idx_orders",
            "view:latest",
            "trigger:orders_log",
            "table:orders_fts",
            "trigger:members",
        ]
    );
    let members = object(&facts, "table:members");
    assert_eq!(members.id("db/schema.sql"), "db/schema.sql::table:members");
    assert_eq!((members.start_line, members.end_line), (2, 7));
    assert_eq!(members.columns, ["id", "mail", "note", "age"]);
    let index = object(&facts, "index:idx_orders");
    assert_eq!(index.columns, ["member_id", "title"]);
    assert_eq!(
        (index.table.as_deref(), index.unique),
        (Some("orders"), true)
    );
    let trigger = object(&facts, "trigger:orders_log");
    assert_eq!(trigger.table.as_deref(), Some("orders"));
    assert_eq!(trigger.event.as_deref(), Some("AFTER UPDATE OF title"));
    let search = object(&facts, "table:orders_fts");
    assert_eq!(search.columns, ["title", "body"]);
    assert_eq!(search.module.as_deref(), Some("fts5"));
}

#[test]
fn constraints_of_columns_and_tables_are_listed() {
    let (_, _, facts) = sql(SCHEMA);
    let lines = |part: &str| -> Vec<String> {
        let constraints = object(&facts, part).constraints.iter();
        constraints
            .map(|one| {
                let name = one.name.as_deref().unwrap_or("-");
                let target = one.references.as_ref();
                let target = target.map_or_else(String::new, |to| {
                    format!(" -> {}({})", to.table, to.columns.join(","))
                });
                format!(
                    "{} {name} ({}){target}",
                    word(&one.kind),
                    one.columns.join(",")
                )
            })
            .collect()
    };
    assert_eq!(
        lines("table:members"),
        ["primary-key - (id)", "unique - (mail)", "check - (age)"]
    );
    assert_eq!(
        lines("table:orders"),
        [
            "foreign-key - (member_id) -> members(id)",
            "primary-key orders_pk (id)",
            "unique orders_title (member_id,title)",
            "check - ()",
            "foreign-key - (title,id) -> titles(name,id)",
        ]
    );
}

#[test]
fn objects_say_which_tables_they_use() {
    let (_, _, facts) = sql(SCHEMA);
    assert_eq!(
        references(&facts),
        [
            "table:orders: members (foreign key references)",
            "table:orders: titles (foreign key references)",
            "index:idx_orders: orders (index on table)",
            "view:latest queries: orders (view selects from)",
            "view:latest queries: members (view selects from)",
            "view:latest queries: regions (view selects from)",
            "trigger:orders_log: orders (trigger fires on table)",
            "trigger:orders_log queries: log (trigger body reads or writes)",
            "trigger:orders_log queries: members (trigger body reads or writes)",
            "trigger:members: members (trigger fires on table)",
            "trigger:members queries: orders (trigger body reads or writes)",
        ]
    );
}

#[test]
fn migrations_refer_from_the_file() {
    let source = "ALTER TABLE members ADD COLUMN name TEXT;
ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (editor) REFERENCES members(id);
ALTER TABLE log RENAME TO events;
CREATE INDEX idx_events ON events(id);
DROP VIEW IF EXISTS latest;
DROP TRIGGER IF EXISTS orders_log;
DROP TABLE IF EXISTS old_a, old_b;
";
    let (status, _, facts) = sql(source);
    assert_eq!(status, FileStatus::Analyzed);
    assert_eq!(
        (facts.renames[0].from.as_str(), facts.renames[0].to.as_str()),
        ("log", "events")
    );
    assert_eq!(
        references(&facts),
        [
            "file: members (migration: ALTER TABLE ADD COLUMN)",
            "constraint:fk: orders (constraint on table)",
            "constraint:fk: members (foreign key references)",
            "file: orders (migration: ALTER TABLE ADD CONSTRAINT)",
            "file: members (migration: foreign key references)",
            "file: log (migration: ALTER TABLE RENAME TO)",
            "index:idx_events: events (index on table)",
            "file: latest (migration: DROP VIEW)",
            "file: old_a (migration: DROP TABLE)",
            "file: old_b (migration: DROP TABLE)",
        ]
    );
}

#[test]
fn an_added_constraint_is_an_object() {
    let source = "ALTER TABLE ONLY shop.orders ADD CONSTRAINT \"fk a\" FOREIGN KEY (x, y)
  REFERENCES members(a, b) ON DELETE CASCADE, ADD CONSTRAINT top CHECK (x > 0), ADD z INT;
ALTER TABLE orders ADD PRIMARY KEY (x);
ALTER TABLE orders DROP CONSTRAINT top;
";
    let (status, _, facts) = sql(source);
    assert_eq!(status, FileStatus::Analyzed);
    let objects: Vec<String> = facts
        .objects
        .iter()
        .map(|one| {
            let only = &one.constraints[0];
            let (table, kind) = (one.table.as_deref().unwrap(), word(&only.kind));
            format!("{} {table} {kind} {:?}", one.part, only.columns)
        })
        .collect();
    assert_eq!(
        objects,
        [
            "constraint:fk a orders foreign-key [\"x\", \"y\"]",
            "constraint:top orders check []",
        ]
    );
}

#[test]
fn other_dialects_are_split_at_the_right_places() {
    let source = "CREATE TABLE a (x TEXT DEFAULT E'it\\'s; fine', `y` INT, KEY idx (x), key TEXT);
CREATE TRIGGER t BEFORE INSERT ON a FOR EACH ROW BEGIN
  IF NEW.x IS NULL THEN SET NEW.x = 1; END IF;
END;
CREATE TABLE b (id INTEGER);
CREATE TABLE b (id INTEGER);
BEGIN; COMMIT;
";
    let (status, reason, facts) = sql(source);
    assert_eq!((status, reason), (FileStatus::Analyzed, None));
    let parts: Vec<&str> = facts.objects.iter().map(|one| one.part.as_str()).collect();
    assert_eq!(parts, ["table:a", "trigger:t", "table:b", "table:b~2"]);
    assert_eq!(facts.objects[0].columns, ["x", "y", "key"]);
}

#[test]
fn a_file_that_is_read_in_part_says_why() {
    for (source, problem) in [
        (
            "CREATE TABLE a (x TEXT DEFAULT 'oops);\nCREATE TABLE b (id INT);",
            "unterminated ' quote opened on line 1",
        ),
        (
            "CREATE TABLE b (id INT);\nCREATE TRIGGER t AFTER INSERT ON b BEGIN DELETE FROM b;",
            "1 BEGIN or CASE block(s) still open",
        ),
        (
            "CREATE TABLE b (id INT);\nCREATE FUNCTION f() RETURNS int AS $$ SELECT 1; $$ LANGUAGE sql;",
            "1 statement(s) matched no recognized SQL form",
        ),
        (
            "SELECT 1; EXECUTE query;",
            "1 statement(s) matched no recognized SQL form",
        ),
    ] {
        let (status, reason, facts) = sql(source);
        assert_eq!(status, FileStatus::Unsupported);
        assert_eq!(reason, Some(format!("Partial SQL extraction: {problem}")));
        assert_eq!(facts.problems, [problem]);
    }
}
