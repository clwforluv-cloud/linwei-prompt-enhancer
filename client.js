window.__ModuleLoader__.load({
  id: '@local/linwei-prompt-enhancer',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const NS = 'linwei-prompt-enhancer';

    const DICTS = {
      en: {
        'btn.idle': 'Bounded brief',
        'btn.busy': 'Rewriting…',
        'btn.applied': 'Restore',
        'tip.empty': 'Draft is empty',
        'tip.noActions': 'No composer inputActions in this surface',
        'tip.pass': 'Chit-chat detected — kept as is',
        'tip.asked': 'Contradictions found — questions in the draft, answer then send',
        'tip.applied': 'Draft replaced. Click again to restore.',
        'tip.restored': 'Original draft restored',
        'tip.failed': 'Rewrite failed: {message}',
        'tip.readFail': 'Cannot read the draft in this surface',
      },
      zh: {
        'btn.idle': '✦ 范式',
        'btn.busy': '改写中…',
        'btn.applied': '还原',
        'tip.empty': '草稿为空',
        'tip.noActions': '当前界面没有 inputActions',
        'tip.pass': '闲聊/确认类输入，保持原样',
        'tip.asked': '发现矛盾，已列出待澄清问题——回答后发送（可还原）',
        'tip.applied': '已替换为带边界任务书，再点一次还原',
        'tip.restored': '已还原原草稿',
        'tip.failed': '改写失败：{message}',
        'tip.readFail': '当前界面读不到草稿',
      },
    };

    // Selector hook props (useInput etc.) must be called DURING RENDER, never
    // inside event handlers. Returns the input state object or null.
    function useInputStateSafe(props) {
      let state = null;
      try {
        if (props && typeof props.useInput === 'function') {
          state = props.useInput((s) => s);
        }
      } catch {
        try {
          if (props && typeof props.useInput === 'function') state = props.useInput();
        } catch {}
      }
      return state && typeof state === 'object' ? state : null;
    }

    function readDraftFromStores(props) {
      try {
        const store = props && props.hooks && props.hooks.input;
        const snap = store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : null;
        if (snap && typeof snap.draft === 'string') return snap.draft;
      } catch {}
      for (const v of Object.values(props || {})) {
        if (v && typeof v === 'object' && typeof v.draft === 'string') return v.draft;
      }
      return null;
    }

    function propKeys(props) {
      try {
        return Object.keys(props || {}).join(',');
      } catch {
        return '?';
      }
    }

    function makeButton(t) {
      return function PromptEnhancerButton(props) {
        // Hook props must be invoked during render; the click handler only
        // reads the latest snapshot through a ref.
        const inputState = useInputStateSafe(props);
        const inputStateRef = React.useRef(inputState);
        inputStateRef.current = inputState;
        const [phase, setPhase] = React.useState('idle'); // idle | busy | applied
        const [tip, setTip] = React.useState('');
        const originalRef = React.useRef(null);
        const timerRef = React.useRef(null);

        const flash = React.useCallback(
          (message) => {
            setTip(message);
            if (timerRef.current) clearTimeout(timerRef.current);
            timerRef.current = setTimeout(() => setTip(''), 5000);
          },
          [setTip]
        );

        React.useEffect(() => () => timerRef.current && clearTimeout(timerRef.current), []);

        const onClick = React.useCallback(async () => {
          const inputActions = props && props.inputActions;
          if (!inputActions || typeof inputActions.setDraft !== 'function') {
            flash(t('tip.noActions') + ' [props: ' + propKeys(props) + ']');
            return;
          }
          if (phase === 'applied') {
            if (originalRef.current != null) inputActions.setDraft(originalRef.current);
            try {
              inputActions.persistDraft && inputActions.persistDraft();
            } catch {}
            originalRef.current = null;
            setPhase('idle');
            flash(t('tip.restored'));
            return;
          }
          if (phase === 'busy') return;
          const snap = inputStateRef.current;
          const draft =
            snap && typeof snap.draft === 'string' ? snap.draft : readDraftFromStores(props);
          if (draft == null) {
            flash(t('tip.readFail') + ' [props: ' + propKeys(props) + ']');
            return;
          }
          if (!draft.trim()) {
            flash(t('tip.empty'));
            return;
          }
          setPhase('busy');
          try {
            const res = await fetch('api/linwei-prompt-enhancer/rewrite', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: props.sessionId || '', draft }),
            });
            const body = await res.json();
            if (!res.ok || !body || body.ok !== true) {
              throw new Error((body && body.error) || 'HTTP ' + res.status);
            }
            if (body.passthrough) {
              setPhase('idle');
              flash(t('tip.pass'));
              return;
            }
            if (body.asked) {
              // contradiction found: the rewrite lists the questions and echoes
              // the draft; adopt it so the user can answer inline, restorable.
              originalRef.current = draft;
              inputActions.setDraft(body.rewritten);
              try {
                inputActions.persistDraft && inputActions.persistDraft();
              } catch {}
              setPhase('applied');
              flash(t('tip.asked'));
              return;
            }
            originalRef.current = draft;
            inputActions.setDraft(body.rewritten);
            try {
              inputActions.persistDraft && inputActions.persistDraft();
            } catch {}
            setPhase('applied');
            flash(t('tip.applied'));
          } catch (e) {
            setPhase('idle');
            flash(t('tip.failed', { message: String((e && e.message) || e).slice(0, 120) }));
          }
        }, [props, phase, flash, t]);

        const label =
          phase === 'busy' ? t('btn.busy') : phase === 'applied' ? t('btn.applied') : t('btn.idle');
        const disabled = phase === 'busy' || (props && props.locked === true);

        return h(
          'div',
          { style: { display: 'inline-flex', alignItems: 'center', gap: '6px' } },
          tip
            ? h(
                'span',
                {
                  style: {
                    fontSize: '11px',
                    opacity: 0.75,
                    maxWidth: '460px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  },
                },
                tip
              )
            : null,
          h(
            'button',
            {
              onClick,
              disabled,
              title:
                '把草稿改写成带边界的任务书（目标/现状/范围/红线/验收/节奏/决策点），并自动整理会话中已提过的事实',
              style: {
                font: 'inherit',
                fontSize: '12px',
                lineHeight: '18px',
                padding: '2px 10px',
                borderRadius: '999px',
                border: '1px solid var(--border-color, rgba(128,128,128,0.35))',
                background: phase === 'applied' ? 'rgba(128,128,128,0.12)' : 'transparent',
                color: 'inherit',
                cursor: disabled ? 'default' : 'pointer',
                opacity: disabled ? 0.5 : 1,
                whiteSpace: 'nowrap',
              },
            },
            label
          )
        );
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, DICTS), 'linwei-prompt-enhancer: dictionaries');
        const t = ctx.locale.bind(NS);
        const Button = makeButton(t);
        ctx.effect(
          () =>
            ctx.slots.inject('conversation.input.right', () =>
              ctx.slots.register(
                { name: 'conversation.input.right', id: 'prompt-bounds', locale: NS },
                Button
              )
            ),
          'linwei-prompt-enhancer: composer button'
        );
      },
    };
  },
});
