//! Java: symbols, names and references.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

const SHOP: &str = r#"package org.example.shop;

import java.util.List;
import java.util.function.*;
import static org.example.Base.limit;

/** A shop. */
@Entity
public class Shop<T> extends Base<T> implements Seller, Runnable {
    /** By id. */
    private final List<T> items = new ArrayList<>();
    protected int count, size = 1;
    static final Store store = Store.open();

    public Shop(Store other) { super(other); this.count = limit; }

    /** Sells one. */
    @Override
    public boolean sell(Item item, String... names) throws Exception {
        count += 1;
        var made = new Item(1, "x");
        made.check(); item.show(); store.keep(item); this.items.clear();
        for (Item one : other()) { one.done(); }
        if (item instanceof Box box) { box.open(); }
        try (Lock lock = take()) { lock.hold(); } catch (Error error) { error.print(); }
        names.forEach(name -> name.trim());
        names.forEach(this::other);
        return super.sell(item);
    }
    private Object other() { return new Runnable() { public void run() { go(); } }; }
    enum Color { RED, GREEN; boolean light() { return this == RED; } }
}

interface Seller extends Named { int MAX = 3; boolean sell(Item item); }
public record Point(int x, Axis y) { public Point { check(x); } }
@interface Mark { String value() default ""; }
"#;

#[test]
fn java_gives_symbols() {
    let file = read("Shop.java", SHOP);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+class Shop",
            "property Shop.items",
            "property Shop.count",
            "property Shop.size",
            "property Shop.store",
            "+constructor Shop.Shop",
            "+method Shop.sell",
            "function Shop.sell.<anon#1>",
            "method Shop.other",
            "class Shop.other.<anon#1>",
            "+method Shop.other.<anon#1>.run",
            "enum Shop.Color",
            "constant Shop.Color.RED",
            "constant Shop.Color.GREEN",
            "method Shop.Color.light",
            "interface Seller",
            "property Seller.MAX",
            "method Seller.sell",
            "+record Point",
            "+property Point.x",
            "+property Point.y",
            "+constructor Point.Point",
            "annotation Mark",
            "method Mark.value",
        ]
    );
    let doc = |name| symbol(facts, name).doc.map(|doc| facts.name(doc));
    assert_eq!(doc("Shop"), Some("A shop."));
    assert_eq!(doc("Shop.items"), Some("By id."));
    assert_eq!(doc("Shop.sell"), Some("Sells one."));
    assert_eq!(
        facts.package.map(|name| facts.name(name)),
        Some("org.example.shop")
    );
    let sell = symbol(facts, "Shop.sell");
    let params: Vec<&str> = sell
        .params
        .iter()
        .map(|param| facts.name(param.name))
        .collect();
    assert_eq!(params, ["item", "names"]);
}

#[test]
fn java_lists_imports_and_parents() {
    let file = read("Shop.java", SHOP);
    let facts = facts(&file);
    assert_eq!(
        imports(facts),
        [
            "named java.util#List as List",
            "wildcard java.util.function#* as -",
            "named org.example.Base#limit as limit",
        ]
    );
    assert_eq!(
        parents(facts),
        [
            "Shop extends Base = ?",
            "Shop implements Seller = Seller",
            "Shop implements Runnable = ?",
            "<anon#1> extends Runnable = ?",
            "Seller extends Named = ?",
        ]
    );
}

#[test]
fn java_binds_calls_and_accesses() {
    let file = read("Shop.java", SHOP);
    let facts = facts(&file);
    assert_has(
        &calls(facts),
        &[
            "file > ArrayList(0) constructor = ?",
            "file > [Store].open(0) member = ?",
            "Shop.Shop > [super].super(1) constructor = own Shop",
            "Shop.sell > Item(2) constructor = ?",
            "Shop.sell > [made: constructed Item].check(0) member = variable",
            "Shop.sell > [item: written Item].show(0) member = parameter",
            "Shop.sell > [store].keep(1) member = Shop.store",
            "Shop.sell > [this.items].clear(0) member = own Shop",
            "Shop.sell > other(0) free = Shop.other",
            "Shop.sell > [one: written Item].done(0) member = variable",
            "Shop.sell > [box: written Box].open(0) member = variable",
            "Shop.sell > [lock: written Lock].hold(0) member = variable",
            "Shop.sell > [error: written Error].print(0) member = catch",
            "Shop.sell.<anon#1> > [name].trim(0) member = parameter",
            "Shop.sell > [super].sell(1) member = own Shop",
            "Shop.other > Runnable(0) constructor = ?",
            "Shop.other.<anon#1>.run > go(0) free = ?",
            "Point.Point > check(1) free = ?",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "Shop.Shop > write [this].count = own Shop",
            "Shop.Shop > read limit = import org.example.Base#limit",
            "Shop.sell > readwrite count = Shop.count",
            "Shop.sell > read [this].other = own Shop",
            "Point.Point > read x = Point.x",
        ],
    );
}

#[test]
fn the_shared_fixture_gives_no_less_than_before() {
    let file = read("sample.java", &shared_fixture("java/sample.java"));
    let floor = [
        ("interface", 2),
        ("class", 5),
        ("enum", 1),
        ("method", 22),
        ("constructor", 5),
    ];
    assert_floor(facts(&file), &floor, 6, 5);
}
