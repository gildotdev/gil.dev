import assert from "node:assert/strict";
import test from "node:test";
import { parseAddress } from "../src/lib/address-book.mjs";

const mailingAddress = {
  name: "Synthetic Example",
  address1: "42 Test Lane",
  address2: "",
  city: "",
  region: "",
  postalCode: "",
  country: "Canada",
};

test("accepts missing or blank email for older and current forms", () => {
  assert.deepEqual(parseAddress(mailingAddress), { ...mailingAddress, email: "" });
  assert.deepEqual(parseAddress({ ...mailingAddress, email: "" }), { ...mailingAddress, email: "" });
});

test("preserves a valid optional email and rejects malformed values", () => {
  const email = "friend+cards@example.com";
  assert.deepEqual(parseAddress({ ...mailingAddress, email: ` ${email} ` }), { ...mailingAddress, email });
  for (const invalidEmail of ["missing-at.example.com", "friend@", "a@@example.com", "a@example.com\n", null]) {
    assert.equal(parseAddress({ ...mailingAddress, email: invalidEmail }), null);
  }
});
