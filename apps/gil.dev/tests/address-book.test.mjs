import assert from "node:assert/strict";
import test from "node:test";
import { parseAddress } from "../src/lib/address-book.mjs";

const mailingAddress = {
  name: "Synthetic Example",
  email: "friend+cards@example.com",
  address1: "42 Test Lane",
  address2: "Unit 2",
  city: "Ottawa",
  region: "ON",
  postalCode: "K1A 0B1",
  country: "Canada",
};

test("requires name, street, city, region, postal code, and country", () => {
  for (const field of ["name", "address1", "city", "region", "postalCode", "country"]) {
    for (const value of [undefined, "", "  "]) {
      assert.equal(parseAddress({ ...mailingAddress, [field]: value }), null, field);
    }
  }
});

test("accepts missing or blank email and apartment fields", () => {
  for (const value of [undefined, "", "  "]) {
    assert.deepEqual(parseAddress({ ...mailingAddress, email: value, address2: value }), {
      ...mailingAddress, email: "", address2: "",
    });
  }
});

test("saves N/A as blank for a unit, region, or postal code that does not apply", () => {
  assert.deepEqual(parseAddress({ ...mailingAddress, address2: "N/A", region: " n/a ", postalCode: "N/A" }), {
    ...mailingAddress, address2: "", region: "", postalCode: "",
  });
});

test("preserves a valid email and rejects malformed values", () => {
  assert.deepEqual(parseAddress({ ...mailingAddress, email: ` ${mailingAddress.email} ` }), mailingAddress);
  for (const invalidEmail of ["missing-at.example.com", "friend@", "a@@example.com", "a@example.com\n", "N/A", null]) {
    assert.equal(parseAddress({ ...mailingAddress, email: invalidEmail }), null);
  }
});
