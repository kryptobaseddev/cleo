//! Python: symbols, names and references.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

const SHOP: &str = r#""""Module text."""
import os.path
import numpy as np
from . import sibling
from ..base.core import Base as Root, helper
from .things import *

__all__ = ["_shown", "Shop"]
LIMIT = 10
counter: Counter = Counter()
first, second = 1, 2

def _shown(a, b: Item = None, *rest, key=1, **more) -> Item:
    """Shows it. And more."""
    global counter
    counter = helper(a, *rest)
    return b.price

@register("shop")
class Shop(Root, Generic[T], metaclass=Meta):
    """The shop."""
    size: int = 3

    def __init__(self, store: Store):
        self.store = store
        self._cache = Cache()
        self.size += LIMIT

    async def sell(self, item):
        await self.store.put(item)
        super().sell(item)
        return [thing.name for thing in self.items if thing]

    @staticmethod
    def make(kind):
        kind.ready()
        def inner():
            return kind
        return inner()

    def _hide(self):
        with open("x") as handle:
            handle.read()
        try:
            pass
        except ValueError as error:
            error.show()

double = lambda x: x * 2
"#;

#[test]
fn python_gives_symbols() {
    let file = read("shop.py", SHOP);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+variable __all__",
            "+constant LIMIT",
            "+variable counter",
            "+variable first",
            "+variable second",
            "+function _shown",
            "+class Shop",
            "+property Shop.size",
            "+constructor Shop.__init__",
            "+property Shop.store",
            "property Shop._cache",
            "+method Shop.sell",
            "+method Shop.make",
            "function Shop.make.inner",
            "method Shop._hide",
            "+function double",
        ]
    );
    let shown = symbol(facts, "_shown");
    assert_eq!(shown.doc.map(|doc| facts.name(doc)), Some("Shows it."));
    let params: Vec<&str> = shown
        .params
        .iter()
        .map(|param| facts.name(param.name))
        .collect();
    assert_eq!(params, ["a", "b", "rest", "key", "more"]);
    assert_eq!(shown.return_type.map(|text| facts.name(text)), Some("Item"));
}

#[test]
fn python_lists_imports_and_parents() {
    let file = read("shop.py", SHOP);
    let facts = facts(&file);
    assert_eq!(
        imports(facts),
        [
            "named os.path#* as os",
            "named numpy#* as np",
            "named .#sibling as sibling",
            "named ..base.core#Base as Root",
            "named ..base.core#helper as helper",
            "wildcard .things#* as -",
        ]
    );
    assert_eq!(
        parents(facts),
        [
            "Shop extends Root = import ..base.core#Base",
            "Shop extends Generic = ?"
        ]
    );
}

#[test]
fn python_binds_calls_and_accesses() {
    let file = read("shop.py", SHOP);
    let facts = facts(&file);
    assert_has(
        &calls(facts),
        &[
            "_shown > helper(..) free = import ..base.core#helper",
            "file > register(1) free = ?",
            "Shop.sell > [self.store].put(1) member = own Shop",
            "Shop.sell > [super].sell(1) member = own Shop",
            "Shop.make > [kind].ready(0) member = parameter",
            "Shop.make > inner(0) free = Shop.make.inner",
            "Shop._hide > [handle: returned open].read(0) member = variable",
            "Shop._hide > [error].show(0) member = catch",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "_shown > write counter = counter",
            "_shown > read [b: written Item].price = parameter",
            "Shop.__init__ > write [self].store = own Shop",
            "Shop.__init__ > readwrite [self].size = own Shop",
            "Shop.__init__ > read LIMIT = LIMIT",
            "Shop.sell > read [self].items = own Shop",
            "Shop.sell > read [thing].name = variable",
        ],
    );
}

#[test]
fn the_shared_fixture_gives_no_less_than_before() {
    let file = read("sample.py", &shared_fixture("python/sample.py"));
    let floor = [
        ("function", 3),
        ("class", 5),
        ("constructor", 5),
        ("method", 11),
    ];
    assert_floor(facts(&file), &floor, 7, 3);
}
