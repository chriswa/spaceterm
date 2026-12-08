/*
 * Imports nothing, deliberately: `src/shared/server-client.ts` runs in the
 * Electron renderer and in mobile Safari, and reads these as values.
 */

/**
 * Version of the *client* socket contract (`ClientMessage`/`ServerMessage`).
 *
 * Until this existed the client socket was unversioned, on the reasoning that
 * the Electron client ships with the server so the two can never disagree.
 * That is an assumption, not a guarantee: a stale server left running from a
 * previous build, a client launched against a `~/.spaceterm/` socket owned by
 * another checkout, or a future headless client all break it — and the failure
 * mode without a handshake is a client half-understanding a reply and acting
 * as though it understood.
 *
 * Same bump rule as the scripts socket: bump on any change an older peer could
 * notice.
 */
export const CLIENT_PROTOCOL_VERSION = 40

/**
 * Oldest client protocol this build still serves.
 *
 * v1 addressed an unarchive by a single entry id, which cannot name an entry
 * nested inside an archived subtree. `node-unarchive` carries a path instead,
 * so a v1 peer's request is not something this build can honour.
 *
 * v2 is still served. It differs only in speech: it expects a `speak`
 * broadcast this build no longer sends, and drove that broadcast into a
 * `cartesia-read` subprocess that no longer exists on any machine. A v2 client
 * therefore loses nothing here that it had — everything else it asks for is
 * answered exactly as before.
 *
 * v4 and below are also still served. They read a surface's context % and
 * transcript line count from `claude-context`/`claude-session-line-count` and
 * `attached`, which v5 dropped in favour of the node fields `node-updated`
 * already carried — so an older client's card footer shows neither. It also
 * loses the plan-diff button, which was removed.
 *
 * v5 and below name no device in `client-hello`, so they can never hold
 * Control; their Talk To Me toggle, replaced in v6 by holding, does nothing.
 *
 * v6 has no hands-free mode (`wake-word-check`, `receptionist-hands-free`,
 * `hands-free-tuning`); it loses nothing else.
 *
 * v7 asks whether a clip is "control" alone rather than whether it starts
 * with it, so this build's wake-word check ("starts with") triggers it on more
 * than it expects; and it never asks for an end phrase. Nothing else differs.
 *
 * v8 never asks whether the speaker has finished (`dictation-turn-check`), so
 * its hands-free dictations end on silence alone; it loses nothing else.
 *
 * v9 has no Control transcript (`receptionist-transcript`, `receptionist-say`,
 * `receptionist-transcript-appended`); it loses nothing else.
 *
 * v10 never sends the phone's audio and lifecycle record (`mobile-events`); it
 * loses nothing else.
 *
 * v11 asks for a hands-free end phrase (`endPhrase`, "over and out") that this
 * build no longer listens for, so its hands-free dictations end only on a
 * pause; it loses nothing else.
 *
 * v12 cannot draw Control's activity (`trace` transcript entries), so it is
 * never sent them; it loses nothing else.
 *
 * v13 cannot mute Control or replay its words, and never reports what it has
 * read (`receptionist-hold`, `-read`, `-replay`, `-catch-up`); it is never sent
 * `consumed` transcript entries, which it would draw as broken replies. It
 * loses nothing else.
 *
 * v14 reports a part of a reply read once it has been on screen a second
 * (`receptionist-read`), which this build ignores; it cannot mark where the
 * user stopped taking Control in (`receptionist-mark`, `-read-all`), and is
 * never sent how far Control's voice has got (`receptionist-speaking`). It
 * loses nothing else.
 *
 * v15 expects `receptionist-hold` `mute` to take Control as well, which it no
 * longer does: holding and muting are independent (`take`, `unmute`). It
 * offers Mute only while it already holds Control, so it loses nothing.
 *
 * v16 still has Summary Chat, which this build does not: its chord and its
 * talk button's follow-ups (`summary-chat-toggle`, `-follow-up`, `-end`) and
 * its Control button's `receptionist-select` are answered with a
 * `server-error`, and a chord press waits on a reply that never comes. It
 * reads a missing `target` in `receptionist-status` as the voice having gone
 * to Summary Chat. Its dictation that pastes into nothing is lost; typing to
 * Control, hands-free and the transcript work as before. *
 * v17 never pauses its canvas (`canvas-pause`), so a phone on it is sent every
 * terminal's snapshots while Control's transcript covers its canvas or its
 * screen is off; it loses nothing else.
 *
 * v18 never says whether its app is behind (`app-behind`), so Control cannot
 * tell the user an iPhone install is waiting; it loses nothing else.
 *
 * v19 cannot draw pictures agents showed the user (`images` transcript
 * entries), so it is never sent them, and never asks for one
 * (`control-image`); it loses nothing else.
 *
 * v20 never reloads its page when the server asks (`reload-page`, Control's
 * refresh_clients), and logs it as an unknown message; it loses nothing else.
 *
 * v21 never hears that the server has taken a restart (`server-restarting`),
 * so a restart another client or Control asked for shows on its restart
 * button only as the connection dropping; it loses nothing else.
 *
 * v22 has no automation cards: it cannot make or edit one (`automation-add`,
 * `-update`, `-clear-queue`), and its node store throws on the `automation`
 * node type, so it must be reloaded once a canvas holds one.
 *
 * v23 runs hands-free itself (`wake-word-check`, `dictation-turn-check`,
 * `hands-free-tuning`), which Voice Operator does now: its checks are answered
 * with a `server-error`, so its hands-free hears nothing. It loses nothing else;
 * the page reloads onto this build's hands-free.
 *
 * v24 sends dictation audio without its offset (`at`) and never resumes a
 * dictation (`dictation-resume`), so a dictation its dropped connection
 * interrupted is lost, as before — now ~30 s after the drop rather than at
 * once. It loses nothing else.
 *
 * v25 hands hands-free's words to Control itself (`receptionist-hands-free`),
 * which this build ignores, as the server does that now; and on the Mac every
 * window plays hands-free's sounds, as it is never told which one should. It
 * loses nothing else.
 *
 * v26 cannot hold Control's backlog (`receptionist-hold-backlog`) and ignores
 * `held` in `receptionist-backlog`; it loses nothing else.
 *
 * v27 ignores `items` in `receptionist-backlog`, so its backlog badge only
 * counts; it loses nothing else.
 *
 * v28 cannot read its device's position (`location-request`), so it is never
 * asked; it loses nothing else.
 *
 * v29 ignores `installUrl` in `mobile-app-install-result`, so a phone away
 * from the Mac's network is only told it could install from a download; it
 * loses nothing else.
 *
 * v30 never says whether its page is behind (`web` in `app-behind`), so
 * Control is never told a refresh is waiting; and it is never sent the
 * download link when Control installs the app (`mobile-app-install-link`). It
 * loses nothing else.
 *
 * v31 cannot end its app once Install is pressed on a download
 * (`mobile-app-quit`), so it is never asked; the user closes it. It loses
 * nothing else.
 *
 * v32 cannot keep what is said after "dictate" hands-free
 * (`dictation-kept`), so it is never sent it, and the words are lost; nor set
 * up the Action button (`action-button-shortcut`). It loses nothing else.
 *
 * v33 raises no notification for a blocked agent (`block-alert`,
 * `block-alert-cleared`), and logs both as unknown messages; it loses nothing
 * else.
 *
 * v34 never gives the server its address for Apple's push service
 * (`push-token`), so it is told of a blocked agent only while connected; it
 * loses nothing else.
 *
 * v35 cannot show the automation event log (`automation-events-query`) and
 * ignores `automation-event`; it loses nothing else.
 *
 * v36 cannot show the history of notifications sent (`notifications-query`)
 * and ignores `notification-sent`; it loses nothing else.
 *
 * v37 has no browser cards: its node store throws on the `browser` node type,
 * so it must be reloaded once a canvas holds one.
 *
 * v38 cannot read or set its device's volume (`device-volume-request`), so
 * Control's device_volume tool tells the user to reload it instead of asking;
 * it loses nothing else.
 *
 * v39 gives no host with its push token, so its notifications do not say
 * which Mac sent them, and tapping one does not move the app to that Mac's
 * tailnet; it loses nothing else.
 */
export const MIN_CLIENT_PROTOCOL_VERSION = 2
