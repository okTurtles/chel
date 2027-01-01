# Signup, registration, and billing

A new user registers by sending the first message of an "ownerless" contract
(an identity contract) to `POST /event`, unauthenticated. That message is
what turns the contract into a new *billable entity*: everything the entity
later creates (groups, chatrooms, files) is attributed to it and billed
together. Because such requests are unauthenticated, they are subject to the
extra checks below. Requests that are authenticated, or that belong to an
existing billable entity, skip them.

- **Request body limit.** Every `POST /event` body over 1 MiB (1048576 bytes)
  is rejected before any of the settings below are consulted, so they cannot
  be raised beyond it.
- **First-message size cap.** `server.signup.maxFirstMessageBytes` (default `8192`)
  bounds the one write an unauthenticated client can make: the first message
  that creates the entity. Larger first messages are rejected with a `413`.
  (Storage the entity uses afterwards is covered by the free allowance below.)
- **Kill switch.** `server.signup.disabled` (default `false`) rejects all new
  registrations with a `403` while existing users are unaffected.
- **Per-IP rate limits.** New registrations per IP address are limited by
  `server.signup.limit.minute`, `server.signup.limit.hour`, and
  `server.signup.limit.day` (defaults `2`/`10`/`50` per IP); exceeding them
  is answered with a `429`. These limits exist to slow down mass registration
  on a public server and would only get in the way locally, so they are
  enforced only when the server runs with `NODE_ENV=production`.
  `server.signup.limit.disabled` can turn them off there too (the server
  logs a warning at startup when the limits are inactive). IPv6 addresses
  are limited per `/64` subnet, their smallest possible allocation. An
  address's windows start with its first registration and follow each other
  back to back, so an exhausted allowance is only restored when its window
  ends, however long the address stays idle in the meantime. A request
  rejected by a longer window still uses up a token of the shorter ones.

Any ownerless root contract can be registered this way, whatever its
contract name, and can claim a name at the same time by sending the
`shelter-namespace-registration` header with its first message. Names
identify billable entities, so the header is ignored (not rejected) on the
first message of a contract that is attributed to an existing entity.

Once registered, storage is metered per billable entity: the identity
contract plus everything it owns. `server.billing.freeAllowanceBytes`
(default `10485760`, i.e. 10 MiB) of storage is free; `0` disables the free
tier. Storage beyond the allowance is charged by the credits worker, which
runs a billing cycle in the background and debits the entity's balance for
the bytes it keeps stored. Balances are recorded but not yet enforced: an
entity whose balance drops below zero is not frozen and can keep writing.
Freezing it is the plan agreed in the discussion of okTurtles/chel#160.

## Running out of credits

Once an hour, the server looks for users whose credits will run out within
two weeks, at the rate they are charged now, and warns them. Each user gets up
to five warnings over those two weeks: the first with two weeks left, then one
each time another fifth of that time has passed. Topping up starts them over,
even with less than two weeks left. A balance that is already at or below zero
gets no warnings, since it is not enforced yet.

A warning has the code `1000`, which means "You are running out of credits and
if you do not refill soon, your data is at risk of deletion." Apps show it in
the user's own language. It goes out over both web push and pubsub, even to a
device that has a websocket open, as plain JSON:

```json
{ "type": "server_message", "data": { "code": 1000 } }
```

Over web push it also has the identity contract ID of the user it is for. The
push service can hold a push for up to a minute, and someone else may have
logged in on that device by then, so apps should only show it if that user is
the one logged in:

```json
{ "type": "server_message", "identityContractID": "<identity contract ID>", "data": { "code": 1000 } }
```

Only the user's own devices get it. A client says which identity is its own by
subscribing to that identity contract with an `authorization` field, a shelter
authorization for it (what `chelonia/shelterAuthorizationHeader` gives):

```json
{ "type": "sub", "channelID": "<identity contract ID>", "authorization": "shelter ..." }
```

Apps do this by calling `sbp('chelonia/pubsub/setIdentity', identityContractID)`
when the user logs in, and when a logged-in session is restored.

A web push subscription stored over that websocket belongs to the same
identity, until the client unsubscribes from it, for example when logging out.
Tabs of the same browser share one, so it stays while another tab is still
logged in. When none of the user's websockets is open, or the message can't be
sent over any of them, it waits on the server and goes out about 2 seconds
after one subscribes this way again. It goes out
once, so a device that comes online later doesn't get it.
