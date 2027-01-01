# Gemini Web の状態を動く形にする設計

今のコードの動きをそのまま写す（不具合があっても直さない）。監査を通ったら、機械 1 つにつき 1 本の PR で `src/gemini-web/<名前>.machine.json` に置き、コードはそれを `src/diagrams/runner.mjs` で動かす。turn は `src/gemini-web/turn.machine.json` にある。残りの 4 本が main に入ったら、このファイルは消す。定義は 5 件とも `inspectDefinition` に指摘なし、`createRunner`（xstate 5.33.5）で起動することを確かめた。

## 共通の決め方

- 時間の上限（`replyTimeoutMs`・`settleMs`・`neverStartedMs`・`noReplyMs`・`retryAfterMs`・`stopBoundMs`）は作成時の引数で、試験は短くする。定義の `after` は固定の整数しか書けないので使わない。今の期限の計算をコードに残し、切れた時にイベント（`TIMEOUT` など）を送る。待つ状態は `open-ended` と、何で終わるかの説明を持つ。
- 停止は、今のコードが停止を見る場所でだけ `STOP_SEEN` を送る。道具の実行中は、MCP の呼び出しが終わってから見る（`running_tools`）。
- データ（チャット URL、差し込みの列、前の往復の返信、押下回数）は今の置き場所のまま。guard は今の条件式をそのまま関数にする。
- 状態は保存しない。turn・send・reply は呼び出し 1 回ごとに作って捨てる。login は Bot ごと、clone-entry は `sessionName` ごとにメモリに持つ（本体の再起動で消えるのは今と同じ）。

## 状態遷移表との対応

| 機械 | README の表の行 |
| --- | --- |
| turn (`turn.machine.json`, driver.mjs。gw-clone-gone も driver が投げる) | gw-open-ok / -login / -stop / -fail / -blank、gw-boot-resume、gw-newchat、gw-turn-rollover、gw-turn-rules、gw-send-rollover、gw-stuck-exit、gw-wait-capped / -end / -refused / -tools、gw-tool-keepalive、gw-steer-natural / -sent / -send-fail / -unsent、gw-mem-*、gw-cap-limited-*、gw-fork-run / -login / -stop |
| send (`send.machine.json`, gemini-page.mjs) | gw-send-allow / -card-stuck / -busy / -ghost / -timeout / -stop / -idle / -race / -attach / -attach-fallback、gw-allow-*、gw-sub-*、gw-consent-nobox、gw-steer-ghost |
| reply (`reply.machine.json`, gemini-page.mjs) | gw-wait-allow / -card-stuck / -card-replaced / -progress / -timeout / -busy-nonode / -never-started / -done / -ghost / -noreply / -login / -stop、gw-steer-interrupt / -defer |
| login (`login.machine.json`, seat-port.mjs) | gw-login-retry、gw-models-bglogin / -fail |
| clone-entry (`clone-entry.machine.json`, seat-port.mjs) | gw-clone-run / -gone / -busy / -login / -stop / -stop-timeout |

機械にしない行：gw-pick-*、gw-task-role-tab、gw-ja-model-names、gw-pick-no-version は、1 回の画面の呼び出しの中の判定で、前の出来事に左右されない。gw-stop-early と gw-stop-reject は seat-port が停止の信号を見る確認で、状態を持たない。gw-reset は停止して終わりを待ち、記録を消す順番の処理。gw-idle-recover は turn を毎回作り直すことそのもの。

## 移し方

- 順番は turn → send → reply → login → clone-entry。
- turn の PR で README の `stateDiagram` を消した。`module.json` の `stateful` と表は 5 本目の PR まで残す（監査の条件）。各 PR は `Stateful-Contract-Rows` で扱う行を挙げる。
- 各 PR で、表の行の試験が変えずに通ることを確かめる。

## 監査で見てほしいこと

1. 期限を `after` にせず、コードの期限計算がイベントを送る形でよいか。
2. 画面の部品（send / reply）を 2 本の機械に分けることと、そのために図の上の状態が増えること。
3. turn の PR で `stateful` の関所が、残りの画面の行より先に外れること。

監査の結果（条件付き合格）：1 と 2 は可。3 は不可で、関所は 5 本目まで残す。指摘 G1〜G9 は上の定義と turn の定義に反映した。login の `ready()` は両方の領域を読み（`required` かつ `cooling` の時だけ login_required）、`modelsLogin` と `logins` の共有 Promise はコードに残す。

## send.machine.json

```json
{
  "id": "gemini-send",
  "version": "1",
  "initial": "looking",
  "on": {
    "STOP_SEEN": {
      "target": ".stopped"
    },
    "FAILED": {
      "target": ".failed",
      "description": "a page or CDP call threw (BROWSER_CDP_CLOSED, a script error)"
    }
  },
  "states": {
    "looking": {
      "tags": [
        "open-ended"
      ],
      "description": "Dry look at the page, nothing pasted. Ends with what the look saw.",
      "on": {
        "CARD": {
          "target": "allowing"
        },
        "BUSY": {
          "target": "waiting_free"
        },
        "IDLE": [
          {
            "target": "attaching",
            "guard": {
              "type": "filesNotAttached"
            }
          },
          {
            "target": "pasting"
          }
        ],
        "TIMEOUT": {
          "target": "failed",
          "description": "replyTimeoutMs from the start of send, read only while it waits (GEMINI_WEB_REPLY_TIMEOUT, nothing sent)"
        }
      }
    },
    "waiting_free": {
      "tags": [
        "open-ended"
      ],
      "description": "A generation runs. Presses a ghost Stop at most twice. Looks again every pollMs; TIMEOUT ends it.",
      "on": {
        "CARD": {
          "target": "allowing"
        },
        "BUSY": {
          "target": "waiting_free"
        },
        "IDLE": [
          {
            "target": "settling",
            "description": "a card was pressed in this send: idle must last settleMs for the rest of it",
            "guard": {
              "type": "cardPressed"
            }
          },
          {
            "target": "attaching",
            "guard": {
              "type": "filesNotAttached"
            }
          },
          {
            "target": "pasting"
          }
        ],
        "TIMEOUT": {
          "target": "failed",
          "description": "replyTimeoutMs from the start of send, read only while it waits (GEMINI_WEB_REPLY_TIMEOUT, nothing sent)"
        }
      }
    },
    "allowing": {
      "tags": [
        "open-ended"
      ],
      "description": "Press the allow button of a consent card.",
      "on": {
        "ALLOWED": {
          "target": "settling"
        },
        "NOT_ALLOWED": {
          "target": "waiting_free"
        },
        "CARD_STUCK": {
          "target": "failed",
          "description": "GEMINI_WEB_CONNECTOR_CONSENT"
        },
        "TIMEOUT": {
          "target": "failed",
          "description": "replyTimeoutMs from the start of send, read only while it waits (GEMINI_WEB_REPLY_TIMEOUT, nothing sent)"
        }
      }
    },
    "settling": {
      "tags": [
        "open-ended"
      ],
      "description": "After a press Stop is not drawn yet: idle counts only once it lasted settleMs.",
      "on": {
        "CARD": {
          "target": "allowing"
        },
        "BUSY": {
          "target": "waiting_free"
        },
        "SETTLED": [
          {
            "target": "attaching",
            "guard": {
              "type": "filesNotAttached"
            }
          },
          {
            "target": "pasting"
          }
        ],
        "TIMEOUT": {
          "target": "failed",
          "description": "replyTimeoutMs from the start of send, read only while it waits (GEMINI_WEB_REPLY_TIMEOUT, nothing sent)"
        }
      }
    },
    "attaching": {
      "tags": [
        "open-ended"
      ],
      "description": "Upload the files, once per send. A file that cannot be attached is noted in the text and the send goes on.",
      "on": {
        "ATTACHED": {
          "target": "pasting"
        }
      }
    },
    "pasting": {
      "tags": [
        "open-ended"
      ],
      "description": "One page call looks again, marks old replies and pastes.",
      "on": {
        "CARD": {
          "target": "allowing"
        },
        "BUSY": {
          "target": "waiting_free"
        },
        "BROKEN": {
          "target": "failed",
          "description": "GEMINI_WEB_SELECTOR_BROKEN: no input or no send button"
        },
        "PASTED": {
          "target": "entering"
        }
      }
    },
    "entering": {
      "tags": [
        "open-ended"
      ],
      "description": "onReady, then a real click on the composer and Enter. Point of no return.",
      "on": {
        "EMPTIED": {
          "target": "sent"
        },
        "NOT_EMPTIED": {
          "target": "clicking"
        }
      }
    },
    "clicking": {
      "tags": [
        "open-ended"
      ],
      "description": "Second try: press the send button.",
      "on": {
        "EMPTIED": {
          "target": "sent"
        },
        "NOT_EMPTIED": {
          "target": "failed",
          "description": "GEMINI_WEB_SELECTOR_BROKEN: send not submitted"
        }
      }
    },
    "sent": {
      "type": "final",
      "description": "composer emptied"
    },
    "failed": {
      "type": "final",
      "description": "thrown"
    },
    "stopped": {
      "type": "final",
      "description": "GEMINI_WEB_STOPPED"
    }
  }
}
```

## reply.machine.json

```json
{
  "id": "gemini-reply",
  "version": "1",
  "initial": "unstarted",
  "on": {
    "STOP_SEEN": {
      "target": ".stopped"
    },
    "CARD": {
      "target": ".allowing"
    },
    "SIGNED_OUT": {
      "target": ".signed_out"
    },
    "TIMEOUT": {
      "target": ".failed",
      "description": "replyTimeoutMs without progress (node count, text, thoughts, a press)"
    },
    "FAILED": {
      "target": ".failed",
      "description": "a page or CDP call threw"
    }
  },
  "states": {
    "unstarted": {
      "tags": [
        "open-ended"
      ],
      "description": "No reply node and no Stop button seen yet. neverStartedMs ends it unless a card was seen.",
      "on": {
        "STARTED": {
          "target": "generating"
        },
        "NEVER_STARTED": {
          "target": "failed",
          "description": "GEMINI_WEB_REPLY_TIMEOUT: generation never started"
        }
      }
    },
    "allowing": {
      "tags": [
        "open-ended"
      ],
      "description": "Press the allow button; progress is not counted again for the same card from the second press. NOT_PRESSED: the card was opening or closing; it does not count as a card seen and does not renew the limit.",
      "on": {
        "PRESSED": [
          {
            "target": "generating",
            "description": "a generation or a reply node was already seen",
            "guard": {
              "type": "generationSeen"
            }
          },
          {
            "target": "unstarted"
          }
        ],
        "CARD_STUCK": {
          "target": "failed",
          "description": "GEMINI_WEB_CONNECTOR_CONSENT"
        },
        "NOT_PRESSED": [
          {
            "target": "generating",
            "description": "a generation or a reply node was already seen",
            "guard": {
              "type": "generationSeen"
            }
          },
          {
            "target": "unstarted"
          }
        ]
      }
    },
    "generating": {
      "tags": [
        "open-ended"
      ],
      "description": "Text or Stop button still changing. TIMEOUT ends a frozen page.",
      "on": {
        "STEER": {
          "target": "interrupting",
          "description": "only while reply text is flowing (gw-steer-interrupt)"
        },
        "SETTLED": {
          "target": "done",
          "description": "text unchanged for settleMs and not busy, or only a ghost Stop is left"
        },
        "ENDED_WITHOUT_NODE": {
          "target": "empty"
        }
      }
    },
    "empty": {
      "tags": [
        "open-ended"
      ],
      "description": "The generation ended and no reply node appeared.",
      "on": {
        "STARTED": {
          "target": "generating"
        },
        "NO_REPLY": {
          "target": "failed",
          "description": "GEMINI_WEB_SELECTOR_BROKEN with noReply after noReplyMs"
        }
      }
    },
    "interrupting": {
      "tags": [
        "open-ended"
      ],
      "description": "Press Stop, wait at most 3 s, return the partial text.",
      "on": {
        "INTERRUPTED": {
          "target": "done"
        }
      }
    },
    "done": {
      "type": "final",
      "description": "the reply text"
    },
    "signed_out": {
      "type": "final",
      "description": "returns an empty string; the driver reports awaiting_login"
    },
    "failed": {
      "type": "final",
      "description": "thrown"
    },
    "stopped": {
      "type": "final",
      "description": "GEMINI_WEB_STOPPED"
    }
  }
}
```

## login.machine.json

```json
{
  "id": "gemini-login",
  "version": "1",
  "type": "parallel",
  "states": {
    "attempt": {
      "initial": "allowed",
      "states": {
        "allowed": {
          "tags": [
            "open-ended"
          ],
          "description": "Automatic Google login may run. Ends when a delivery or the model list meets the signed-out page.",
          "on": {
            "AUTO_LOGIN": {
              "target": "cooling"
            }
          }
        },
        "cooling": {
          "tags": [
            "open-ended"
          ],
          "description": "One try was made. Ends when the try is cleared or retryAfterMs passed (read when the next delivery asks).",
          "on": {
            "TRY_CLEARED": {
              "target": "allowed",
              "description": "the login worked, a turn did not end signed out, loginDone, or the owner wait ended"
            },
            "COOLDOWN_OVER": {
              "target": "allowed"
            }
          }
        }
      }
    },
    "owner": {
      "initial": "not_needed",
      "states": {
        "not_needed": {
          "tags": [
            "open-ended"
          ],
          "description": "ready. Ends when a turn still finds the signed-out page.",
          "on": {
            "OWNER_NEEDED": {
              "target": "required",
              "actions": [
                {
                  "type": "requestOwnerLogin"
                }
              ]
            }
          }
        },
        "required": {
          "tags": [
            "open-ended"
          ],
          "description": "login_required was told to the listeners and the Owner pane opened. Ends when the tab is signed in or gone, or a turn works.",
          "on": {
            "OWNER_NEEDED": {
              "target": "required",
              "actions": [
                {
                  "type": "requestOwnerLogin"
                }
              ]
            },
            "OWNER_WAIT_OVER": {
              "target": "not_needed",
              "description": "loginDone, the login wait ended, or a turn worked"
            }
          }
        }
      }
    }
  }
}
```

## clone-entry.machine.json

```json
{
  "id": "gemini-clone-entry",
  "version": "1",
  "initial": "absent",
  "states": {
    "absent": {
      "tags": [
        "open-ended"
      ],
      "description": "No turn of this clone. Ends with run or stop.",
      "on": {
        "RUN": {
          "target": "running"
        },
        "STOP": {
          "target": "stopping"
        }
      }
    },
    "running": {
      "tags": [
        "open-ended"
      ],
      "description": "One turn (machine gemini-turn). Ends with the turn or a stop. A second run is refused (GEMINI_WEB_CLONE_BUSY). gw-clone-gone is thrown by the turn.",
      "on": {
        "TURN_ENDED": {
          "target": "absent"
        },
        "STOP": {
          "target": "stopping"
        }
      }
    },
    "stopping": {
      "tags": [
        "open-ended"
      ],
      "description": "Abort the turn, wait at most stopBoundMs, delete the record. RUN is refused (GEMINI_WEB_CLONE_BUSY). TURN_ENDED ends the wait and changes no state. REMOVED, REMOVE_FAILED and STOP_TIMEOUT count only for the latest stop.",
      "on": {
        "REMOVED": {
          "target": "absent",
          "guard": {
            "type": "latestStop"
          }
        },
        "REMOVE_FAILED": {
          "target": "absent",
          "description": "the record stays; execution asks again",
          "guard": {
            "type": "latestStop"
          }
        },
        "STOP_TIMEOUT": {
          "target": "running",
          "description": "the turn did not end: it still counts",
          "guard": {
            "type": "latestStop"
          }
        },
        "STOP": {
          "target": "stopping",
          "description": "each stop waits for the turn itself and deletes the record"
        }
      }
    }
  }
}
```
