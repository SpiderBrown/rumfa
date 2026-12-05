# SMS fallback: what goes by SMS, when, and how it is merged

When an agent's phone has no data, the Rumfa Agent app builds a short coded SMS from what the agent already
entered. The agent never types it: the app opens the phone's messages app with the text ready, sent to the
organisation's Rumfa number (`smsNumber` in the app's config), and the agent presses Send. When data comes back,
the app still sends its own copy (with photos); the server recognises the two as one.

Every message ends with the agent code (`K7F3`) and a two-digit checksum (`C71`). The server accepts a message
only when:

- the checksum matches (a figure changed by hand in the messages app is refused);
- it comes from the phone number registered for that agent code.

The sender gets a short reply either way.

## When the app offers SMS

| What | Offered after | Notes |
|---|---|---|
| SOS, violence, ballot snatching (critical) | 20 seconds | The SOS screen asks "Send by SMS now?" by itself |
| Result (EC8A figures) | 3 minutes | Figures only; the photo uploads when data returns |
| Other problem reports, "call me back" | 2 minutes | |
| Live count totals | 10 minutes without internet, then every 15 minutes if the count changed; at once when the agent presses Finish without internet | Running totals only, never single taps |

If the phone shows no network at all, results, reports and "call me back" are offered at once.

Live counts are always sent as running totals (with a sequence number, so nothing counts twice), kept on the phone
first. The agent sees every tap at once; the phone sends the totals every 2 seconds by default (all taps since the
last send in one small message), over the app's open live connection (socket; plain HTTP when it isn't connected).
Rumfa Console → Load and health sets the gap ("Phones send live counts every", 0 = every tap at once; or
`LIVE_COUNT_EVERY_SECONDS` on the API) and a longer one the server uses by itself while it is busy writing counts
("When the server is busy, phones send every", 5 s). On a slow network the phone waits at least 3 times as long as
its last send took (up to 30 s), and further apart while there is no signal (4 s, 8 s … up to 1 minute). As soon as
the signal returns it sends straight away. Finish always goes at once. The server pushes the new totals to the
room's screens within about a second.

## Templates

All examples are for polling unit `19-28-02-003`, agent code `7F3`. The checksums are real, made by the same code
the app uses.

### 1. Final result (the agent has no data at the unit)

```
R1 19-28-02-003 V1 RG607 AC265 RJ4 TV261 APC83 NNPP149 PDP28 ADC1 K7F3 C71
```

| Part | Meaning |
|---|---|
| `R1` | Result message, format 1 |
| `19-28-02-003` | Polling unit |
| `V1` | The phone's version of this sheet (1, then 2, 3 … after corrections) |
| `RG607` | Registered voters |
| `AC265` | Accredited voters |
| `RJ4` | Rejected (invalid) ballots |
| `TV261` | Total valid votes |
| `APC83 NNPP149 PDP28 ADC1` | Votes per party (parties with 0 are left out; the server fills them in) |
| `K7F3` | Agent code |
| `C71` | Checksum |

74 characters. A ballot where all 18 parties got votes still fits in one SMS: 142 of 160 characters.

Reply: `Result for 19-28-02-003 received (ref 3f9a12c0).`

### 2. Same result, sent again by the app when data returns (with the photo)

The app sends the same figures as version 1. The server finds the SMS copy and merges them into one result, with
the photo attached. No second result is created and no new version.

### 3. The agent corrects the result (version 2)

```
R1 19-28-02-003 V2 RG607 AC265 RJ4 TV261 APC85 NNPP147 PDP28 ADC1 K7F3 C73
```

This becomes version 2 of the unit's result, marked *Changed since version 1 (sms): APC 83 → 85, NNPP 149 → 147*.
The room gets a "Result changed after it was sent" case on the legal desk.

Reply: `Result for 19-28-02-003 received (ref …). It differs from what you sent before; the room will check it.`

### 4. An old copy arrives late

The network delivers the version 1 SMS after version 2 is already in. It is not used: the unit's result stays at
version 2, and the SMS stays in the SMS log.

Reply: `Result for 19-28-02-003 version 1 not used: version 2 from your phone is already in.`

### 5. Live count while sorting, no data

```
L1 19-28-02-003 N57 APC41 NNPP72 PDP13 IV2 K7F3 C41
```

| Part | Meaning |
|---|---|
| `L1` | Live count message, format 1 |
| `N57` | The phone's count number (it goes up with every change; the newest wins) |
| `APC41 NNPP72 PDP13` | Running totals per party |
| `IV2` | Invalid ballots so far |

Reply: `Live count for 19-28-02-003 received: 128 ballots.`

Later, if the count changed and there is still no data:

```
L1 19-28-02-003 N141 APC70 NNPP121 PDP22 ADC1 IV3 K7F3 C94
```

### 6. Live count finished, no data

```
L1 19-28-02-003 N212 APC83 NNPP149 PDP28 ADC1 IV4 END K7F3 C00
```

`END` means sorting is finished at the unit. Reply: `Live count for 19-28-02-003 received: 265 ballots, finished.`

When data returns, the app sends its own copy of the count:

- **Same count number:** changes nothing.
- **Newer count number:** replaces the SMS totals.
- **Older live-count SMS arriving late:** ignored, with no reply sent and nothing to pay for.

### 7. SOS and serious problems

```
I1 19-28-02-003 TSOS SC K7F3 C77     SOS
I1 19-28-02-003 TV SC K7F3 C92       Violence or attack
I1 19-28-02-003 TBS SC K7F3 C35      Ballot box snatching
```

`T` is the problem code and `S` the severity (`C` critical, `H` high, `M` medium, `L` low).

Reply: `Report for 19-28-02-003 received. The situation room will call you.`

### 8. Other problems

```
I1 19-28-02-003 TBF SH K7F3 C72      BVAS not working
I1 19-28-02-003 TML SM K7F3 C54      Materials or officials not arrived
```

### 9. Call me back

```
B1 RU K7F3 C41      Problem at my polling unit
B1 RA K7F3 C38      App or phone problem
```

Reply: `Your coordinator will call you shortly.`

### 10. Refused messages

**A figure edited in the messages app** (`NNPP149` changed to `NNPP194`):

```
R1 19-28-02-003 V1 RG607 AC265 RJ4 TV261 APC83 NNPP194 PDP28 ADC1 K7F3 C71
```

The checksum no longer matches. Reply: `Message not accepted. Please resend from the app.`

**From a phone that isn't the agent's registered line:**

Reply: `Not accepted: this phone number is not the one registered for your agent code. Send from your registered line, or call your coordinator.`

## Not sent by SMS

- **Photos and videos:** too big; they wait for data.
- **Single live-count taps:** only totals travel.
- **Chat messages, and the running "accredited so far" numbers:** these wait for data.

## Not built yet

- **The inbound number.** Until the Rumfa SMS number is set in the app's config, the app does not offer SMS at all.
- **Signed messages.** The checksum stops mistakes, not a determined forger. The plan is a per-phone signature in
  place of the checksum.
- **A location code** on SOS and problem reports.
- **SMS for the final accredited and close-of-poll figures, and for the arrival check-in.**
