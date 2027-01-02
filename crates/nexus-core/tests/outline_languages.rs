//! C, C++ and Ruby: symbols, what they bring in, and calls in the same file.

#![allow(missing_docs, clippy::unwrap_used, clippy::expect_used)]

mod common;

use common::*;

#[test]
fn c_gives_symbols_includes_and_calls() {
    let source = r#"#include <stdio.h>
#include "own/list.h"
#ifndef LIST_H
#define LIST_H
#define MAX(a, b) ((a) > (b) ? (a) : (b))
#define SIZE 10

/* One item. */
typedef struct item { int id; struct item *next; int (*show)(int); } item;
typedef struct { char *name; } box_t;
typedef unsigned long id_t;
union any { int i; float f; };
enum color { RED, GREEN };
static int count = 0;
const char *const title = "x";

int add(item *to, int id);
static void *hidden(void);

/* Adds one. */
int add(item *to, int id) {
  item *last = to;
  for (int i = 0; i < SIZE; i++) { last = last->next; }
  count += MAX(id, to->id);
  printf("%d", helper(count));
  return (*to).show(id);
}
#endif
"#;
    let file = read("list.c", source);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+macro MAX",
            "+macro SIZE",
            "+struct item",
            "+property item.id",
            "+property item.next",
            "+property item.show",
            "+struct box_t",
            "+property box_t.name",
            "+typedef id_t",
            "+union any",
            "+property any.i",
            "+property any.f",
            "+enum color",
            "variable count",
            "+constant title",
            "+function add",
            "function hidden",
        ]
    );
    let add = symbol(facts, "add");
    assert_eq!(add.doc.map(|doc| facts.name(doc)), Some("Adds one."));
    assert_eq!((add.start_line, add.params.len()), (21, 2));
    assert_eq!(
        imports(facts),
        ["include <stdio.h>#* as -", "include own/list.h#* as -"]
    );
    assert_has(
        &calls(facts),
        &[
            "add > MAX(2) free = MAX",
            "add > printf(2) free = ?",
            "add > helper(1) free = ?",
            "add > [to: written item].show(1) member = parameter",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "add > read SIZE = SIZE",
            "add > readwrite count = count",
            "add > read [last: written item].next = variable",
        ],
    );
}

#[test]
fn cpp_gives_symbols_parents_and_calls() {
    let source = r#"#include "shop.hpp"
namespace market {
/// A shop.
template <typename T>
class Shop : public Base<T>, private other::Mixin {
 public:
  explicit Shop(int size) : size_(size) { fill(); }
  ~Shop();
  int size() const { return this->size_; }
  void sell(const Item& item);
  void sell(int id);
 private:
  void fill();
  int size_ = 0;
};
using Id = int;
static void helper() {}
}
void market::Shop<int>::sell(const Item& item) {
  Store store;
  store.keep(item);
  auto* made = new Item(1);
  market::helper();
  std::sort<int>(a, b);
  auto run = [&](int x) { return twice(x); };
}
void Far::go() {}
"#;
    let file = read("shop.cpp", source);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+namespace market",
            "+class market.Shop",
            "+constructor market.Shop.Shop",
            "+method market.Shop.~Shop",
            "+method market.Shop.size",
            "+method market.Shop.sell",
            "+method market.Shop.sell~2",
            "+method market.Shop.fill",
            "+property market.Shop.size_",
            "+type_alias market.Id",
            "function market.helper",
            "+method Shop.sell",
            "function Shop.sell.<anon#1>",
            "+method Far.go",
        ]
        .map(|name| name.replace("~Shop", "%7EShop"))
    );
    assert_eq!(
        parents(facts),
        ["Shop extends Base = ?", "Shop extends other::Mixin = ?"]
    );
    assert_has(
        &calls(facts),
        &[
            "market.Shop.Shop > fill(0) free = market.Shop.fill",
            "Shop.sell > [store: written Store].keep(1) member = variable",
            "Shop.sell > Item(1) constructor = ?",
            "Shop.sell > [market].helper(0) member = market",
            "Shop.sell > [std].sort(2) member = ?",
            "Shop.sell.<anon#1> > twice(1) free = ?",
        ],
    );
    assert_has(
        &accesses(facts),
        &["market.Shop.size > read [this].size_ = own market.Shop"],
    );
}

#[test]
fn ruby_gives_symbols_requires_and_calls() {
    let source = r#"require 'json'
require_relative 'base/store'

# A market.
module Market
  LIMIT = 10
  # A shop.
  class Shop < Base::Store
    include Comparable
    attr_accessor :name, :size

    # Makes one.
    def initialize(store, *rest, size: 1, &block)
      @store = store
      item = Item.new(size)
      item.check(LIMIT)
      refresh
      size.to_s
    end

    def self.open(path) = new(path)

    private

    def refresh
      [1].each { |one| show(one) }
      self.name = JSON.parse(helper)
      run = ->(x) { twice(x) }
    rescue Error => error
      error.show
    end
  end
  class Shop::Inner; end
end
"#;
    let file = read("shop.rb", source);
    assert_eq!(word(&file.status), "analyzed", "{:?}", file.reason);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+module Market",
            "+constant Market.LIMIT",
            "+class Market.Shop",
            "+property Market.Shop.name",
            "+property Market.Shop.size",
            "+constructor Market.Shop.initialize",
            "+method Market.Shop.open",
            "method Market.Shop.refresh",
            "function Market.Shop.refresh.<anon#1>",
            "+class Market.Shop.Inner",
        ]
    );
    let shop = symbol(facts, "Market.Shop");
    assert_eq!(shop.doc.map(|doc| facts.name(doc)), Some("A shop."));
    assert_eq!(
        imports(facts),
        ["require json#* as -", "require ./base/store#* as -"]
    );
    assert_eq!(
        parents(facts),
        [
            "Shop extends Base::Store = ?",
            "Shop implements Comparable = ?"
        ]
    );
    assert_has(
        &calls(facts),
        &[
            "Market.Shop.initialize > Item(1) constructor = ?",
            "Market.Shop.initialize > [item: constructed Item].check(1) member = variable",
            "Market.Shop.initialize > refresh(0) free = Market.Shop.refresh",
            "Market.Shop.initialize > [size].to_s(0) member = parameter",
            "Market.Shop.open > new(1) free = ?",
            "Market.Shop.refresh > show(1) free = ?",
            "Market.Shop.refresh > helper(0) free = ?",
            "Market.Shop.refresh > [error].show(0) member = catch",
            "Market.Shop.refresh.<anon#1> > twice(1) free = ?",
        ],
    );
    assert_has(
        &accesses(facts),
        &["Market.Shop.initialize > read LIMIT = Market.LIMIT"],
    );
}
