import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeDb, makeOrder, makeProduct } from "./support/fake-mongo.mjs";
import { reserveForOrder } from "@/lib/reservations/store";
import { confirmManualBankTransfer } from "@/lib/payments/manual-bank";
const id="FNY-20261207-CARD";
const reference="CARD-784992-001";

test("admin card payment settles an exact decimal amount only once",async()=>{
  const db=new FakeDb({replicaSet:true});
  db.collection("products").docs.push(makeProduct({id:"p-1",name:"Kettle",stock:5,price:1999.99}));
  db.collection("orders").docs.push(makeOrder({
    id, channel:"admin",status:"pending_payment",payment:{method:"card",status:"pending"},
    items:[{productId:"p-1",name:"Kettle",unitPrice:1999.99,qty:2}],subtotal:3999.98,total:3999.98
  }));
  const held=await reserveForOrder(db,{orderId:id,email:"customer@example.com",lines:[{productId:"p-1",qty:2}]});
  assert.equal(held.ok,true);
  const input={orderId:id,reference,amountMinor:399998,actor:"admin@example.com",method:"card"};
  for(const amountMinor of [399997,399999]){
    const result=await confirmManualBankTransfer(db,{...input,amountMinor});
    assert.equal(result.ok,false);
  }
  assert.equal((await db.collection("orders").findOne({id})).payment.status,"pending");
  const first=await confirmManualBankTransfer(db,input);
  assert.equal(first.ok,true);
  assert.equal(first.result.outcome,"paid");
  const order=await db.collection("orders").findOne({id});
  assert.equal(order.payment.method,"card");
  assert.equal(order.payment.confirmation.amountReceivedMinor,399998);
  const retry=await confirmManualBankTransfer(db,input);
  assert.equal(retry.ok,true);
  assert.equal(retry.result.alreadyProcessed,true);
  assert.equal((await db.collection("products").findOne({id:"p-1"})).stock,3);
  assert.equal((await db.collection("payment_events").findOne({_id:`evt:${reference}`})).kind,"manual_card");
});
