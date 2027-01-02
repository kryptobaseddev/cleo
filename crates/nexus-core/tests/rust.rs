//! Rust: symbols, names and references.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

const SHOP: &str = r#"//! Module text.

use std::collections::{self, HashMap as Map, hash_map::*};
pub use crate::base::Base;
use super::helper;
mod other;

/// The most.
pub const LIMIT: usize = 10;
static COUNT: AtomicUsize = AtomicUsize::new(0);
pub type Id = String;

/// Counts.
#[macro_export]
macro_rules! count { ($x:expr) => { $x }; }

/// A shop.
#[derive(Debug)]
pub struct Shop<T> {
    /// By id.
    pub items: Map<Id, T>,
    title: String,
}

pub struct Pair(u8, u8);
pub enum State { Open, Closed { by: Id } }

/// Sells.
pub trait Sell: Base + fmt::Debug {
    /// Sells one.
    fn sell(&mut self, id: &Id) -> bool;
    fn twice(&mut self) { self.sell(LIMIT); }
}

impl<T: Clone> Shop<T> {
    const SIZE: u8 = 1;
    pub fn new(title: String) -> Self {
        let items = Map::new();
        Self { items, title }
    }
    pub fn load() -> Result<Self, Error> { Shop::new(helper()).check()? }
    fn check(self) -> Self { self.title.clear(); self.items = Vec::<T>::with(Self::SIZE); self }
}

impl<T> Sell for Shop<T> {
    fn sell(&mut self, id: &Id) -> bool {
        let item = item(id);
        let item = item.next();
        if let Some(found) = self.items.get(id) { found.done(); }
        match self.state { State::Open => LIMIT, other => other.code() };
        self.count += 1;
        assert!(self.items.is_empty(), "{}", ready(LIMIT));
        (0..3).map(|n| n.show()).all(helper)
    }
}

impl From<Far> for Id { fn from(_: Far) -> Id { todo!() } }
impl Far { fn near(&self) { self.go(); } }

mod inner {
    use super::*;
    pub(crate) fn hidden() { helper(); count!(1); }
}
"#;

#[test]
fn rust_gives_symbols() {
    let file = read("shop.rs", SHOP);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "module other",
            "+constant LIMIT",
            "static COUNT",
            "+type_alias Id",
            "+macro count",
            "+struct Shop",
            "+property Shop.items",
            "property Shop.title",
            "+struct Pair",
            "+enum State",
            "+constant State.Open",
            "+constant State.Closed",
            "+trait Sell",
            "+method Sell.sell",
            "+method Sell.twice",
            "impl impl Shop",
            "constant Shop.SIZE",
            "+constructor Shop.new",
            "+constructor Shop.load",
            "method Shop.check",
            "impl impl Sell for Shop",
            "+method Shop.sell",
            "function Shop.sell.<anon#1>",
            "impl impl From%3CFar> for Id",
            "+constructor Id.from",
            "impl impl Far",
            "method Far.near",
            "module inner",
            "+function inner.hidden",
        ]
    );
    let doc = |name| symbol(facts, name).doc.map(|doc| facts.name(doc));
    assert_eq!(doc("LIMIT"), Some("The most."));
    assert_eq!(doc("count"), Some("Counts."));
    assert_eq!(doc("Shop"), Some("A shop."));
    assert_eq!(doc("Shop.items"), Some("By id."));
    assert_eq!(doc("Sell.sell"), Some("Sells one."));
}

#[test]
fn rust_lists_imports_and_parents() {
    let file = read("shop.rs", SHOP);
    let facts = facts(&file);
    assert_eq!(
        imports(facts),
        [
            "named std#collections as collections",
            "named std::collections#HashMap as Map",
            "wildcard std::collections::hash_map#* as -",
            "named crate::base#Base as Base",
            "named super#helper as helper",
            "named self::other#* as -",
            "wildcard super#* as -",
        ]
    );
    let passed_on: Vec<bool> = facts
        .imports
        .iter()
        .map(|import| import.reexported)
        .collect();
    assert_eq!(passed_on, [false, false, false, true, false, false, false]);
    assert_eq!(
        parents(facts),
        [
            "Sell extends Base = import crate::base#Base",
            "Sell extends fmt::Debug = ?",
            "Shop implements Sell = Sell",
            "Id implements From = ?",
        ]
    );
}

#[test]
fn rust_binds_calls_and_accesses() {
    let file = read("shop.rs", SHOP);
    let facts = facts(&file);
    assert_has(
        &calls(facts),
        &[
            "file > [AtomicUsize].new(1) member = ?",
            "Sell.twice > [self].sell(1) member = own Sell",
            "Shop.new > [Map].new(0) member = import std::collections#HashMap",
            "Shop.load > [Shop].new(1) member = Shop",
            "Shop.load > helper(0) free = import super#helper",
            "Shop.load > [(): returned Shop::new].check(0) member = expression",
            "Shop.check > [self.title].clear(0) member = own Shop",
            "Shop.check > [Vec].with(1) member = ?",
            "Shop.sell > item(1) free = ?",
            "Shop.sell > [item: returned item].next(0) member = variable",
            "Shop.sell > [self.items].get(1) member = own Shop",
            "Shop.sell > [found].done(0) member = variable",
            "Shop.sell > [other].code(0) member = variable",
            "Shop.sell > assert(..) macro = ?",
            "Shop.sell > [self.items].is_empty(..) member = own Shop",
            "Shop.sell > ready(..) free = ?",
            "Shop.sell.<anon#1> > [n].show(0) member = parameter",
            "Far.near > [self].go(0) member = own impl Far",
            "inner.hidden > helper(0) free = ?",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "Sell.twice > read LIMIT = LIMIT",
            "Shop.check > write [self].items = own Shop",
            "Shop.check > read [Self].SIZE = own Shop",
            "Shop.sell > read [State].Open = State",
            "Shop.sell > readwrite [self].count = own Shop",
            "Shop.sell > read helper = import super#helper",
        ],
    );
}

#[test]
fn the_shared_fixture_gives_no_less_than_before() {
    let file = read("sample.rs", &shared_fixture("rust/sample.rs"));
    let floor = [
        ("type_alias", 1),
        ("constant", 1),
        ("static", 1),
        ("enum", 1),
        ("impl", 9),
        ("method", 14),
        ("trait", 2),
        ("struct", 5),
        ("property", 9),
        ("constructor", 5),
        ("function", 4),
        ("module", 1),
    ];
    assert_floor(facts(&file), &floor, 8, 4);
}
