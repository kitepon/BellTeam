# Gemini Web の状態を動く形にする設計

今のコードの動きをそのまま写す（不具合があっても直さない）。監査を通ったら、機械 1 つにつき 1 本の PR で `src/gemini-web/<名前>.machine.json` に置き、コードはそれを `src/diagrams/runner.mjs` で動かす。5 本が main に入ったら、このファイルは消す。定義は 5 件とも `inspectDefinition` に指摘なし、`createRunner`（xstate 5.33.5）で起動することを確かめた。

## 共通の決め方

- 時間の上限（`replyTimeoutMs`・`settleMs`・`neverStartedMs`・`noReplyMs`・`retryAfterMs`・`stopBoundMs`）は作成時の引数で、試験は短くする。定義の `after` は固定の整数しか書けないので使わない。今の期限の計算をコードに残し、切れた時にイベント（`TIMEOUT` など）を送る。待つ状態は `open-ended` と、何で終わるかの説明を持つ。
- 停止は、今のコードが停止を見る場所でだけ `STOP_SEEN` を送る。道具の実行中は、MCP の呼び出しが終わってから見る（`running_tools`）。
- データ（チャット URL、差し込みの列、前の往復の返信、押下回数）は今の置き場所のまま。guard は今の条件式をそのまま関数にする。
- 状態は保存しない。turn・send・reply は呼び出し 1 回ごとに作って捨てる。login は Bot ごと、clone-entry は `sessionName` ごとにメモリに持つ（本体の再起動で消えるのは今と同じ）。

## 状態遷移表との対応

| 機械 | README の表の行 |
| --- | --- |
| turn (`turn.machine.json`, driver.mjs) | gw-open-ok / -login / -stop / -fail / -blank、gw-boot-resume、gw-newchat、gw-turn-rollover、gw-turn-rules、gw-send-rollover、gw-stuck-exit、gw-wait-capped / -end / -refused / -tools、gw-tool-keepalive、gw-steer-natural / -sent / -send-fail / -unsent、gw-mem-*、gw-cap-limited-*、gw-fork-run / -login / -stop |
| send (`send.machine.json`, gemini-page.mjs) | gw-send-allow / -card-stuck / -busy / -ghost / -timeout / -stop / -idle / -race / -attach / -attach-fallback、gw-allow-*、gw-sub-*、gw-consent-nobox、gw-steer-ghost |
| reply (`reply.machine.json`, gemini-page.mjs) | gw-wait-allow / -card-stuck / -card-replaced / -progress / -timeout / -busy-nonode / -never-started / -done / -ghost / -noreply / -login / -stop、gw-steer-interrupt / -defer |
| login (`login.machine.json`, seat-port.mjs) | gw-login-retry、gw-models-bglogin / -fail |
| clone-entry (`clone-entry.machine.json`, seat-port.mjs) | gw-clone-run / -gone / -busy / -login / -stop / -stop-timeout |

機械にしない行：gw-pick-*、gw-task-role-tab、gw-ja-model-names、gw-pick-no-version は、1 回の画面の呼び出しの中の判定で、前の出来事に左右されない。gw-stop-early と gw-stop-reject は seat-port が停止の信号を見る確認で、状態を持たない。gw-reset は停止して終わりを待ち、記録を消す順番の処理。gw-idle-recover は turn を毎回作り直すことそのもの。

## 移し方

- 順番は turn → send → reply → login → clone-entry。
- turn の PR で、README の `stateDiagram` と `module.json` の `stateful` を消す（表と裁定の文章は残す）。そこから残り 4 本が入るまで、表の更新を求める CI の関所は効かない。行ごとの試験（Test ID の題名）はそのまま残る。
- 各 PR で、表の行の試験が変えずに通ることを確かめる。

## 監査で見てほしいこと

1. 期限を `after` にせず、コードの期限計算がイベントを送る形でよいか。
2. 画面の部品（send / reply）を 2 本の機械に分けることと、そのために図の上の状態が増えること。
3. turn の PR で `stateful` の関所が、残りの画面の行より先に外れること。

## turn.machine.json

```json
{
  "id": "gemini-turn",
  "version": "1",
  "initial": "preparing",
  "on": {
    "STOP_SEEN": {
      "target": ".stopped",
      "description": "the driver saw its stop flag at a check point, or a wait ended with GEMINI_WEB_STOPPED"
    },
    "FAILED": {
      "target": ".failed",
      "description": "the error is thrown to the caller; after a reply timeout or a consent card the saved chat is dropped (gw-stuck-exit)"
    }
  },
  "states": {
    "preparing": {
      "tags": [
        "open-ended"
      ],
      "description": "Load the record, hub, unsent memory and the tab. Ends when the tab is there or a step throws.",
      "on": {
        "TAB_READY": {
          "target": "opening"
        }
      }
    },
    "opening": {
      "tags": [
        "open-ended"
      ],
      "description": "Open the chat, check the login, pick the model, build the first prompt. Ends when the page answers or its own limits throw.",
      "on": {
        "SIGNED_OUT": {
          "target": "awaiting_login"
        },
        "PROMPT_READY": [
          {
            "target": "rolling_over",
            "description": "saved chat over the size limit and this is not a continuation round",
            "guard": {
              "type": "overSize"
            }
          },
          {
            "target": "sending_part",
            "description": "longer than one paste",
            "guard": {
              "type": "hasMoreParts"
            }
          },
          {
            "target": "sending"
          }
        ]
      }
    },
    "rolling_over": {
      "tags": [
        "open-ended"
      ],
      "description": "Open a blank chat, pick the model, rebuild the prompt.",
      "on": {
        "PROMPT_READY": [
          {
            "target": "sending_part",
            "guard": {
              "type": "hasMoreParts"
            }
          },
          {
            "target": "sending"
          }
        ]
      }
    },
    "sending_part": {
      "tags": [
        "open-ended"
      ],
      "description": "page.send of a part that only asks for OK (machine gemini-send).",
      "on": {
        "SENT": {
          "target": "awaiting_ack"
        },
        "STUCK_CHAT": {
          "target": "reopening",
          "description": "first send into a resumed chat ended in a reply timeout or a dead consent card (gw-send-rollover)"
        }
      }
    },
    "awaiting_ack": {
      "tags": [
        "open-ended"
      ],
      "description": "page.awaitReply of the OK (machine gemini-reply).",
      "on": {
        "ACKED": [
          {
            "target": "sending_part",
            "guard": {
              "type": "hasMoreParts"
            }
          },
          {
            "target": "sending"
          }
        ]
      }
    },
    "sending": {
      "tags": [
        "open-ended"
      ],
      "description": "page.send of the message that is answered. A sent steer resolves when this ends.",
      "on": {
        "SENT": {
          "target": "waiting"
        },
        "STUCK_CHAT": {
          "target": "reopening"
        }
      }
    },
    "reopening": {
      "tags": [
        "open-ended"
      ],
      "description": "Press Stop, forget the chat URL, open a blank one, rebuild the whole message.",
      "on": {
        "SIGNED_OUT": {
          "target": "awaiting_login"
        },
        "PROMPT_READY": {
          "target": "opening_again"
        }
      }
    },
    "opening_again": {
      "description": "The same size and part checks as after opening; no event is awaited.",
      "always": [
        {
          "target": "rolling_over",
          "guard": {
            "type": "overSize"
          }
        },
        {
          "target": "sending_part",
          "guard": {
            "type": "hasMoreParts"
          }
        },
        {
          "target": "sending"
        }
      ]
    },
    "waiting": {
      "tags": [
        "open-ended"
      ],
      "description": "page.awaitReply (machine gemini-reply). A steer may cut it.",
      "on": {
        "SIGNED_OUT": {
          "target": "awaiting_login"
        },
        "REPLIED": [
          {
            "target": "running_tools",
            "description": "pseudoMcp only",
            "guard": {
              "type": "hasCalls"
            }
          },
          {
            "target": "next_round",
            "description": "repair hint, waiting steer, or a round that may have been cut by the tool cap",
            "guard": {
              "type": "needsAnotherRound"
            }
          },
          {
            "target": "recording"
          }
        ],
        "CAP_CUT": {
          "target": "next_round",
          "description": "no reply node, but the seat made calls this round (gw-wait-noreply)"
        }
      }
    },
    "running_tools": {
      "tags": [
        "open-ended"
      ],
      "description": "Run the calls of the reply. A stop does not leave this state: running MCP calls finish first.",
      "on": {
        "TOOLS_DONE": {
          "target": "next_round"
        }
      }
    },
    "next_round": {
      "tags": [
        "open-ended"
      ],
      "description": "Pick the model again and build the next prompt in the same chat.",
      "on": {
        "PROMPT_READY": [
          {
            "target": "rolling_over",
            "guard": {
              "type": "overSize"
            }
          },
          {
            "target": "sending_part",
            "guard": {
              "type": "hasMoreParts"
            }
          },
          {
            "target": "sending"
          }
        ],
        "SIGNED_OUT": {
          "target": "awaiting_login"
        },
        "CONFIGURE_FAILED_WITH_ANSWER": {
          "target": "recording",
          "description": "the quota ran out between rounds: deliver what was answered (gw-cap-limited-held)"
        }
      }
    },
    "recording": {
      "tags": [
        "open-ended"
      ],
      "description": "Save the chat and hand the turn to Throughline. A later steer stays queued.",
      "on": {
        "RECORDED": {
          "target": "done"
        }
      }
    },
    "done": {
      "type": "final",
      "description": "the reply, or the refusal notice"
    },
    "failed": {
      "type": "final",
      "description": "thrown to the caller"
    },
    "stopped": {
      "type": "final",
      "description": "{ state: stopped }"
    },
    "awaiting_login": {
      "type": "final",
      "description": "{ state: awaiting_login }; the seat port decides (machine gemini-login)"
    }
  }
}
```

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
    "TIMEOUT": {
      "target": ".failed",
      "description": "replyTimeoutMs from the start of send; before the submit only (GEMINI_WEB_REPLY_TIMEOUT, nothing sent)",
      "guard": {
        "type": "notSubmitting"
      }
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
        ]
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
            "target": "attaching",
            "guard": {
              "type": "filesNotAttached"
            }
          },
          {
            "target": "pasting"
          }
        ]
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
        ]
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
      "description": "Press the allow button; progress is not counted again for the same card from the second press.",
      "on": {
        "PRESSED": {
          "target": "unstarted"
        },
        "CARD_STUCK": {
          "target": "failed",
          "description": "GEMINI_WEB_CONNECTOR_CONSENT"
        }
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
          "description": "One try was made. Ends with a working login, the end of the owner wait, or retryAfterMs (read when the next delivery asks).",
          "on": {
            "LOGGED_IN": {
              "target": "allowed"
            },
            "OWNER_WAIT_ENDED": {
              "target": "allowed"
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
              "target": "required"
            }
          }
        },
        "required": {
          "tags": [
            "open-ended"
          ],
          "description": "login_required was told to the listeners and the Owner pane opened. Ends when the tab is signed in or gone, or a turn works.",
          "on": {
            "LOGGED_IN": {
              "target": "not_needed"
            },
            "OWNER_WAIT_ENDED": {
              "target": "not_needed"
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
      "description": "One turn (machine gemini-turn). Ends with the turn or a stop. A second run is refused (GEMINI_WEB_CLONE_BUSY).",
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
      "description": "Abort the turn, wait at most stopBoundMs, delete the record.",
      "on": {
        "REMOVED": {
          "target": "absent"
        },
        "REMOVE_FAILED": {
          "target": "absent",
          "description": "the record stays; execution asks again"
        },
        "STOP_TIMEOUT": {
          "target": "running",
          "description": "the turn did not end: it still counts"
        }
      }
    }
  }
}
```
