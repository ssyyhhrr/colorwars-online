import { useState } from "react";
import HowToPlay from "./HowToPlay";

export const NAME_KEY = "colorwars-name";

export default function Home({
  onCreate,
  onJoin,
  invite,
  onDismissInvite,
}: {
  onCreate: (name: string) => void;
  onJoin: (code: string, name: string) => void;
  /** Room code from an invite link, when the visitor still needs to pick a name. */
  invite: string | null;
  onDismissInvite: () => void;
}) {
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) ?? "");
  const [code, setCode] = useState("");
  const [showRules, setShowRules] = useState(false);

  const remember = () => {
    localStorage.setItem(NAME_KEY, name.trim());
  };

  return (
    <div className="home-screen">
      <h1 className="title">
        <span className="title-box">
          <span className="title-word title-word-color">Color</span>
          <span className="title-word title-word-wars">Wars</span>
        </span>
        <span className="title-online">online</span>
      </h1>

      {invite ? (
        <div className="card home">
          <p className="subtitle">
            You’ve been invited to room <strong>{invite}</strong> — pick a name and jump in.
          </p>

          <label className="field">
            <span className="field-head">
              <span>Your name</span>
              <span className="player-badge">2–8 players</span>
            </span>
            <input
              value={name}
              maxLength={16}
              placeholder="e.g. Hayden"
              autoFocus
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  remember();
                  onJoin(invite, name.trim());
                }
              }}
            />
          </label>

          <button
            className="btn primary"
            onClick={() => {
              remember();
              onJoin(invite, name.trim());
            }}
          >
            Join room
          </button>

          <button className="btn subtle" onClick={onDismissInvite}>
            Leave
          </button>
        </div>
      ) : (
        <div className="card home">
          <p className="subtitle">
            Fill your circles, set off chain reactions, and take over the whole board.
          </p>

          <label className="field">
            <span className="field-head">
              <span>Your name</span>
              <span className="player-badge">2–8 players</span>
            </span>
            <input
              value={name}
              maxLength={16}
              placeholder="e.g. Hayden"
              onChange={(e) => setName(e.target.value)}
            />
          </label>

          <button
            className="btn primary"
            onClick={() => {
              remember();
              onCreate(name.trim());
            }}
          >
            Create a room
          </button>

          <div className="divider">or join a friend</div>

          <div className="join-row">
            <input
              className="code-input"
              value={code}
              maxLength={4}
              placeholder="CODE"
              onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && code.length === 4) {
                  remember();
                  onJoin(code, name.trim());
                }
              }}
            />
            <button
              className="btn"
              disabled={code.length !== 4}
              onClick={() => {
                remember();
                onJoin(code, name.trim());
              }}
            >
              Join
            </button>
          </div>
        </div>
      )}

      <button className="how-to-play-btn" onClick={() => setShowRules(true)}>
        <span aria-hidden="true">?</span> How to play
      </button>

      {showRules && <HowToPlay onClose={() => setShowRules(false)} />}
    </div>
  );
}
