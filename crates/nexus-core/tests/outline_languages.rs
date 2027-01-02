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
            "+constant color.RED",
            "+constant color.GREEN",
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
            "function market.Shop.sell.<anon#1>",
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
            "market.Shop.sell > [store: written Store].keep(1) member = variable",
            "market.Shop.sell > Item(1) constructor = ?",
            "market.Shop.sell > [market].helper(0) member = market",
            "market.Shop.sell > [std].sort(2) member = ?",
            "market.Shop.sell.<anon#1> > twice(1) free = ?",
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

#[test]
fn c_constants_and_pointers_are_bound() {
    let source = "enum level { LOW = 1, HIGH };
enum { LIMIT = 9 };
struct list { struct list *next; int size; };
static int grow(struct list *to) { to->size++; return to->next->size + HIGH + LIMIT; }
int (*handler)(struct list *) = grow;
int use(void) { enum { INNER }; return grow(0) + INNER; }
";
    let file = read("a.c", source);
    let facts = facts(&file);
    assert_has(
        &symbols(facts),
        &[
            "+constant level.LOW",
            "+constant LIMIT",
            "function grow",
            "+variable handler",
        ],
    );
    assert_has(
        &accesses(facts),
        &[
            "grow > readwrite [to: written list].size = parameter",
            "grow > read HIGH = level.HIGH",
            "grow > read LIMIT = LIMIT",
            "file > read grow = grow",
        ],
    );
    assert_has(&calls(facts), &["use > grow(1) free = grow"]);
}

#[test]
fn c_without_a_body_is_one_function_with_it() {
    let source = "/* Opens it. */
int open_it(const char *name);
int open_it(const char *name)
{
  return read_all(name);
}
struct later;
#ifdef WIN
int place(void) { return 1; }
#else
int place(void) { return 2; }
#endif
";
    let file = read("a.c", source);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        ["+function open_it", "+function place", "+function place~2"]
    );
    let open = symbol(facts, "open_it");
    assert_eq!((open.start_line, open.end_line), (3, 6));
    assert_eq!(open.doc.map(|doc| facts.name(doc)), Some("Opens it."));
}

#[test]
fn cpp_methods_belong_to_the_class_their_path_names() {
    let source = "struct C { void f(); };
namespace a {
struct C { void f(); void g(int x); int n; };
}
namespace a { void free_one(); }
void a::C::f() { one(); this->n = 1; g(2); }
void C::f() { two(); }
void b::Other::h() { three(); }
";
    let file = read("a.cpp", source);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+struct C",
            "+method C.f",
            "+namespace a",
            "+struct a.C",
            "+method a.C.f",
            "+method a.C.g",
            "+property a.C.n",
            "+function a.free_one",
            "+method Other.h",
        ]
    );
    assert_has(
        &calls(facts),
        &[
            "a.C.f > one(0) free = ?",
            "C.f > two(0) free = ?",
            "Other.h > three(0) free = ?",
        ],
    );
    assert_has(&accesses(facts), &["a.C.f > write [this].n = own a.C"]);
}

#[test]
fn cpp_enums_templates_and_nested_types_are_read() {
    let source = "enum class Color { Red, Green };
enum Level { Low };
template <class T> T most(T a, T b) { return a > b ? a : b; }
class Outer {
 public:
  class Inner { public: void run() { most<int>(1, 2); } };
  Inner make() { return Inner(); }
};
int pick() { Outer o; o.make(); return Low; }
";
    let file = read("a.cpp", source);
    let facts = facts(&file);
    assert_has(
        &symbols(facts),
        &[
            "+constant Color.Red",
            "+constant Level.Low",
            "+function most",
            "+method Outer.Inner.run",
        ],
    );
    assert_has(
        &calls(facts),
        &[
            "Outer.Inner.run > most(2) free = most",
            "pick > [o: written Outer].make(0) member = variable",
        ],
    );
    assert_has(&accesses(facts), &["pick > read Low = Level.Low"]);
}

#[test]
fn a_ruby_class_that_is_opened_again_stays_one() {
    let source = "module A
  class B
    def x; end
    private
    def hidden; end
  end
end
class A::B
  def y; x; end
end
class A::B
  def z; end
end
";
    let file = read("a.rb", source);
    let facts = facts(&file);
    assert_eq!(
        symbols(facts),
        [
            "+module A",
            "+class A.B",
            "+method A.B.x",
            "method A.B.hidden",
            "+method A.B.y",
            "+method A.B.z",
        ]
    );
    assert_has(&calls(facts), &["A.B.y > x(0) free = A.B.x"]);
}

#[test]
fn ruby_blocks_see_the_names_around_them() {
    let source = "LIMIT = 2
def total(list, start = LIMIT)
  sum = start
  list.each do |one, two|
    sum += weight(one)
  end
  list.map { |one| one.size }
  first, *rest = list
  other = rest
  sum
end
total([1])
";
    let file = read("a.rb", source);
    let facts = facts(&file);
    let calls = calls(facts);
    assert_has(
        &calls,
        &[
            "total > weight(1) free = ?",
            "total > [one].size(0) member = parameter",
            "file > total(1) free = total",
        ],
    );
    // Local names are no calls.
    for name in ["sum", "one", "rest", "start"] {
        assert!(
            !calls
                .iter()
                .any(|line| line.contains(&format!("> {name}("))),
            "{calls:#?}"
        );
    }
    assert_has(&accesses(facts), &["total > read LIMIT = LIMIT"]);
}
