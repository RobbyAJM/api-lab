# FIX protocol client (FIX 4.2 / 4.4)

API Lab is one of the few general-purpose API clients that speaks the **FIX protocol** (Financial Information eXchange). You can open a FIX initiator session, build and send messages, and read a decoded transcript in the same desktop app you use for HTTP and gRPC. The FIX engine is written in Rust (`packages/fix-client`) and runs natively, with no Java or QuickFIX installation required.

Postman, Insomnia, Bruno and Hoppscotch have no FIX support.

## Sessions

- **Versions:** FIX 4.2 and FIX 4.4 (`BeginString` `FIX.4.2` / `FIX.4.4`).
- **Role:** initiator. API Lab connects to your acceptor, such as an exchange simulator, broker UAT or in-house gateway.
- **Session settings:** `SenderCompID`, `TargetCompID`, heartbeat interval, `Username` / `Password` on Logon, and an option to reset sequence numbers on Logon.
- **Administrative flow:** Logon, Heartbeat, Test Request and Logout are handled for you, with sequence-number validation.
- **Secrets:** passwords and other sensitive values are masked in the UI until you reveal them.

## Transport

| Mode | Use it when |
|---|---|
| **Direct TCP** | The acceptor accepts plain TCP, for example a local simulator or a private network. |
| **Managed stunnel** | The acceptor needs TLS. API Lab starts and stops `stunnel` for you, with CA file, client certificate and key (mutual TLS), and peer verification. Requires `stunnel` on `PATH` or an explicit executable path. |
| **External stunnel** | You already run your own `stunnel` (or another TLS tunnel). API Lab connects to its local listener. |

## Building messages

- **Dictionary-backed message builder.** Choose a message type and fill fields by name, with enum values offered from the bundled FIX 4.2/4.4 dictionaries.
- **Raw editor.** Write tag=value messages directly, with syntax highlighting, hover tooltips for tags and enums, and a multiline view.
- **Variables.** Use `{{VARIABLES}}` from the active environment, for example for account IDs or credentials.

## Reading the transcript

Every inbound and outbound message is shown in a grouped inspector that decodes tags to field names and enum values to their meanings. You can click any tag or enum for its dictionary reference, and switch between newest-first and oldest-first order.

## FIX in workflows

The workflow builder has **FIX session** and **FIX send** nodes, so you can script an end-to-end scenario. For example: fetch a token over HTTP, look up an instrument over gRPC, then open a FIX session and send a `NewOrderSingle` built from those values. Inbound replies appear in the session transcript.

## Who uses this

Teams who build or test trading systems, broker connectivity, order management systems and exchange gateways. It also suits anyone who needs a quick, visual FIX test session without writing a QuickFIX application.

<sub>Bundled dictionary data includes QuickFIX/FIX Repository structure and Apache-2.0 FIX Orchestra descriptions; see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).</sub>
