import { useState } from 'react';
import { PLAYER_COLORS } from '../colors';

const NAME_KEY = 'colorwars-name';

export default function Home({
  onCreate,
  onJoin,
}: {
  onCreate: (name: string) => void;
  onJoin: (code: string, name: string) => void;
}) {
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) ?? '');
  const [code, setCode] = useState('');

  const remember = () => {
    localStorage.setItem(NAME_KEY, name.trim());
  };

  const title = 'Color Wars';

  return (
    <div className="card home">
      <h1 className="title">
        <span className="title-box">
          {title.split('').map((ch, i) =>
            ch === ' ' ? (
              <span key={i}>&nbsp;</span>
            ) : (
              <span key={i} style={{ color: PLAYER_COLORS[i % PLAYER_COLORS.length].main }}>
                {ch}
              </span>
            ),
          )}
        </span>
        <span className="title-online">online</span>
      </h1>
      <p className="subtitle">
        Fill your circles, set off chain reactions, and take over the whole board. 2–8 players.
      </p>

      <label className="field">
        <span>Your name</span>
        <input
          value={name}
          maxLength={16}
          placeholder="e.g. Sam"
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
          onChange={(e) => setCode(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ''))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && code.length === 4) {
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
  );
}
