/**
 * Copyright © Mage-OS. All rights reserved.
 * See LICENSE.txt / LICENSE_AFL.txt for license details.
 */
define(['jquery'], function ($) {
    'use strict';

    /* Prefix -> legend label. Order matters: first match wins. */
    var CATEGORIES = [
        ['SQL:', 'sql'],
        ['CACHE:', 'cache'],
        ['SESSION:', 'session'],
        ['OBSERVER:', 'observer'],
        ['EVENT:', 'event'],
        ['WEBAPI:', 'webapi'],
        ['GRAPHQL:', 'graphql'],
        ['INDEXER:', 'indexer'],
        ['MVIEW:', 'indexer'],
        ['HTTP:', 'http'],
        ['SEARCH:', 'search'],
        ['CLI:', 'cli'],
        ['EAV', 'eav'],
        ['TEMPLATE:', 'template'],
        ['BLOCK', 'template'],
        ['LAYOUT', 'layout']
    ];

    /* Timings are rounded to microseconds, so containment needs a hair of slack. */
    var EPSILON_MS = 0.0005;

    /*
     * Enough of MySQL to show the shape of a statement. Longer forms come first so the alternation
     * cannot match a prefix and leave the rest of the phrase plain (GROUP before BY, and so on).
     */
    var SQL_KEYWORDS = [
        'SELECT', 'INSERT INTO', 'INSERT', 'UPDATE', 'DELETE', 'REPLACE INTO', 'REPLACE',
        'STRAIGHT_JOIN', 'LEFT OUTER JOIN', 'RIGHT OUTER JOIN', 'INNER JOIN', 'CROSS JOIN',
        'LEFT JOIN', 'RIGHT JOIN', 'JOIN', 'UNION ALL', 'UNION', 'GROUP BY', 'ORDER BY',
        'PARTITION BY', 'FROM', 'WHERE', 'HAVING', 'LIMIT', 'OFFSET', 'VALUES', 'SET', 'AS', 'ON',
        'AND', 'OR', 'NOT', 'IN', 'EXISTS', 'BETWEEN', 'LIKE', 'IS NULL', 'IS NOT NULL', 'IS',
        'NULL', 'DISTINCT', 'COUNT', 'SUM', 'MIN', 'MAX', 'AVG', 'CASE', 'WHEN', 'THEN', 'ELSE',
        'END', 'ASC', 'DESC', 'DUPLICATE KEY', 'ON DUPLICATE', 'IGNORE', 'FOR UPDATE',
        'CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'TABLE', 'INDEX', 'DESCRIBE', 'SHOW', 'EXPLAIN',
        'COMMIT', 'ROLLBACK', 'BEGIN', 'IF', 'IFNULL', 'COALESCE', 'CONCAT', 'SUBSTRING'
    ];

    return function (config) {
        var runs = config.runs || [],
            rows = [],
            spans = [],
            meta = {},
            maxSelf = 0,
            heatCeiling = 0,
            collapsed = {},
            /* Captured statements per timer id; empty unless the run used MAGE_PROFILER_SQL=query. */
            sqlById = {},
            sortKey = null,
            sortDir = -1,
            el = {
                run: document.getElementById('mp-profiler-run'),
                filter: document.getElementById('mp-profiler-filter'),
                time: document.getElementById('mp-profiler-time'),
                timeOut: document.getElementById('mp-profiler-time-out'),
                mem: document.getElementById('mp-profiler-mem'),
                memOut: document.getElementById('mp-profiler-mem-out'),
                expand: document.getElementById('mp-profiler-expand'),
                collapse: document.getElementById('mp-profiler-collapse'),
                reset: document.getElementById('mp-profiler-reset'),
                timelineRadio: document.getElementById('mp-profiler-mode-timeline'),
                timelineLabel: document.getElementById('mp-profiler-mode-timeline-label'),
                meta: document.getElementById('mp-profiler-meta'),
                count: document.getElementById('mp-profiler-count'),
                showAll: document.getElementById('mp-profiler-show-all'),
                body: document.getElementById('mp-profiler-body'),
                empty: document.getElementById('mp-profiler-empty'),
                table: document.getElementById('mp-profiler-table'),
                timeline: document.getElementById('mp-profiler-timeline'),
                legend: document.getElementById('mp-profiler-legend'),
                axis: document.getElementById('mp-profiler-axis'),
                tlRows: document.getElementById('mp-profiler-tl-rows'),
                sql: document.getElementById('mp-profiler-sql')
            };

        if (!el.run || !el.body) {
            return;
        }

        /*
         * One indicator element per sortable header, created once. Appending a span keeps the header
         * label - which comes escaped from the template - untouched. The arrows are drawn in CSS
         * rather than typed as glyphs: the table is monospace, and Menlo/Consolas have no U+21C5, so
         * a character would render as tofu.
         */
        var headers = Array.prototype.map.call(
            el.table.querySelectorAll('.mp-profiler__th'),
            function (th) {
                var indicator = document.createElement('span');

                indicator.className = 'mp-profiler__sort';
                th.appendChild(indicator);

                return { th: th, key: th.getAttribute('data-sort'), indicator: indicator };
            }
        );

        /**
         * Show which column is sorted and which way. Neutral glyph on the rest, so every column
         * advertises that it is sortable at all.
         *
         * @returns {void}
         */
        function renderSortIndicators() {
            headers.forEach(function (header) {
                var active = sortKey === header.key;

                header.th.classList.toggle('mp-profiler__th--active', active);

                if (!active) {
                    header.indicator.className = 'mp-profiler__sort';
                    header.th.removeAttribute('aria-sort');

                    return;
                }

                /* sortDir -1 puts the largest first, i.e. descending. */
                header.indicator.className = 'mp-profiler__sort mp-profiler__sort--' +
                    (sortDir === -1 ? 'desc' : 'asc');
                header.th.setAttribute('aria-sort', sortDir === -1 ? 'descending' : 'ascending');
            });
        }

        /**
         * Classify a span by its leaf name.
         *
         * Not by `id`: ids are full nested paths like "magento->store.resolve->SQL:SELECT (store)",
         * so a prefix test against the id never matches and everything falls through to "other".
         *
         * @param {Object} span
         * @returns {String}
         */
        function category(span) {
            var name = span.name || span.id || '',
                i;

            for (i = 0; i < CATEGORIES.length; i++) {
                if (name.indexOf(CATEGORIES[i][0]) === 0) {
                    return CATEGORIES[i][1];
                }
            }

            return 'other';
        }

        /**
         * @returns {String}
         */
        function mode() {
            var checked = document.querySelector('input[name="mp-profiler-mode"]:checked');

            return checked ? checked.value : 'tree';
        }

        /**
         * @param {String} value
         * @returns {void}
         */
        function setMode(value) {
            var input = document.querySelector('input[name="mp-profiler-mode"][value="' + value + '"]');

            if (input) {
                input.checked = true;
            }
        }

        /**
         * Rows arrive in hierarchical order, so a row's subtree is the following rows with a greater
         * depth. That gives both the child links and the self time in one pass.
         *
         * @param {Array} list
         * @returns {void}
         */
        function buildTree(list) {
            var stack = [];

            list.forEach(function (row, index) {
                var childTime = 0,
                    i;

                row.index = index;
                row.hasChildren = index + 1 < list.length && list[index + 1].depth > row.depth;

                stack.length = row.depth;
                row.parent = row.depth > 0 && stack.length ? stack[row.depth - 1] : null;
                stack[row.depth] = index;

                for (i = index + 1; i < list.length; i++) {
                    if (list[i].depth <= row.depth) {
                        break;
                    }
                    if (list[i].depth === row.depth + 1) {
                        childTime += list[i].time_ms;
                    }
                }
                row.self_ms = Math.round((row.time_ms - childTime) * 1000) / 1000;
            });
        }

        /**
         * Link each span to the span it nests inside. Spans arrive in start order, so a stack of the
         * still-open ones is enough - but the test has to be the id path, not the depth.
         *
         * Depth alone lies here in a way it does not for the rows. A row exists for every level of
         * every path, but a span only exists for a call that actually closed: the outermost `magento`
         * timer is still running when the report is written, so it has no span at all. Popping by
         * depth would then hand `magento->LAYOUT` to whichever depth-0 span happened to come last -
         * a `cache_frontend_create` that closed 500 ms earlier - and the timeline would indent the
         * whole page render under a cache warm-up.
         *
         * @param {Array} list
         * @returns {void}
         */
        function buildSpanTree(list) {
            var stack = [];

            list.forEach(function (span, index) {
                var top;

                span.index = index;

                while (stack.length) {
                    top = list[stack[stack.length - 1]];

                    /*
                     * Two ways to not be this span's parent: a different path, or the same path but an
                     * earlier call that had already returned. The second happens when the real parent
                     * span was dropped at the span cap - without the clock test the orphan would
                     * attach to whichever earlier call of the same timer is still on the stack.
                     */
                    if (span.id.indexOf(top.id + '->') === 0 &&
                        top.start_ms + top.dur_ms + EPSILON_MS >= span.start_ms + span.dur_ms) {
                        break;
                    }

                    stack.pop();
                }

                span.parent = stack.length ? stack[stack.length - 1] : null;
                stack.push(index);
            });
        }

        /**
         * @param {Object} row
         * @returns {Boolean}
         */
        function isHidden(row) {
            var parent = row.parent;

            while (parent !== null && parent !== undefined) {
                if (collapsed[parent]) {
                    return true;
                }
                parent = rows[parent].parent;
            }

            return false;
        }

        /**
         * Which entries to keep when the filters hide rather than highlight: the matches, plus every
         * ancestor of a match. Dropping the ancestors is what used to make hiding impossible in a
         * tree - a surviving child would hang off nothing - so they stay, marked as context.
         *
         * One reverse pass is enough: entries are in pre-order, so a parent's index is always lower
         * than its children's and is still ahead of the cursor when a child sets it.
         *
         * @param {Array} list Rows or spans, already linked by buildTree()/buildSpanTree().
         * @param {Function} predicate
         * @returns {Array} Keep flag per index.
         */
        function matchClosure(list, predicate) {
            var keep = list.map(predicate),
                i,
                parent;

            for (i = list.length - 1; i >= 0; i--) {
                if (!keep[i]) {
                    continue;
                }

                parent = list[i].parent;

                while (parent !== null && parent !== undefined && !keep[parent]) {
                    keep[parent] = true;
                    parent = list[parent].parent;
                }
            }

            return keep;
        }

        /**
         * The three filter controls, read live from the DOM - nothing mirrors them into state.
         *
         * @returns {Object}
         */
        function filters() {
            return {
                needle: el.filter.value.toLowerCase(),
                minTime: parseFloat(el.time.value) || 0,
                minMem: parseFloat(el.mem.value) || 0
            };
        }

        /**
         * Whether any filter is narrowing anything. With nothing set there is no such thing as a
         * match, so no row is highlighted and the count line says so.
         *
         * @returns {Boolean}
         */
        function filtering() {
            var f = filters();

            return f.needle !== '' || f.minTime > 0 || f.minMem > 0;
        }

        /**
         * Keep every row and highlight the matches, rather than hiding the rest.
         *
         * @returns {Boolean}
         */
        function showAll() {
            return !el.showAll || el.showAll.checked;
        }

        /**
         * Whether the filters are removing entries rather than just tinting them.
         *
         * @returns {Boolean}
         */
        function hiding() {
            return filtering() && !showAll();
        }

        /**
         * @param {Object} row
         * @returns {Boolean}
         */
        function isMatch(row) {
            var f = filters();

            if (f.needle && row.id.toLowerCase().indexOf(f.needle) === -1) {
                return false;
            }

            return row.time_ms >= f.minTime && row.emalloc_kb >= f.minMem;
        }

        /**
         * The timeline filters on its own fields: a span's own duration, and no memory at all.
         *
         * @param {Object} span
         * @returns {Boolean}
         */
        function isSpanMatch(span) {
            var f = filters();

            if (f.needle && span.id.toLowerCase().indexOf(f.needle) === -1) {
                return false;
            }

            return span.dur_ms >= f.minTime;
        }

        /**
         * @param {Object} a
         * @param {Object} b
         * @returns {Number}
         */
        function compareRows(a, b) {
            var x = a[sortKey],
                y = b[sortKey];

            if (typeof x === 'string' || typeof y === 'string') {
                return String(x).localeCompare(String(y)) * sortDir;
            }

            return ((x || 0) - (y || 0)) * sortDir;
        }

        /**
         * Sort siblings under each parent, then re-flatten pre-order.
         *
         * A global sort would reorder rows across levels and leave the indentation describing a tree
         * that is no longer there. Sorting within a parent keeps every child under its own parent, so
         * "slowest child of this timer" is still a question the column answers.
         *
         * Safe on a filtered list because matchClosure() keeps a kept row's parent: no subtree ever
         * loses its link back to a root.
         *
         * @param {Array} list
         * @returns {Array}
         */
        function sortTree(list) {
            var byParent = {},
                out = [];

            list.forEach(function (row) {
                var key = row.parent === null || row.parent === undefined ? 'r' : row.parent;

                (byParent[key] = byParent[key] || []).push(row);
            });

            Object.keys(byParent).forEach(function (key) {
                byParent[key].sort(compareRows);
            });

            (function walk(key) {
                (byParent[key] || []).forEach(function (row) {
                    out.push(row);
                    walk(row.index);
                });
            }('r'));

            return out;
        }

        /**
         * @returns {Array}
         */
        function visibleRows() {
            var cut = hiding(),
                keep,
                list;

            if (cut) {
                keep = matchClosure(rows, isMatch);
                list = rows.filter(function (row) {
                    return keep[row.index];
                });
            } else {
                list = rows.slice();
            }

            if (sortKey) {
                list = sortTree(list);
            }

            /*
             * A path to a match is expanded on its way in - hunting for a match only to find it folded
             * away would defeat the filter. The collapse state is kept, not cleared, so it comes back
             * when the filter does.
             */
            if (!cut) {
                list = list.filter(function (row) {
                    return !isHidden(row);
                });
            }

            return list;
        }

        /**
         * Milliseconds with a thousands separator: a bar's own duration is unreadable as 15550.24,
         * and the timeline's whole job is comparing magnitudes at a glance.
         *
         * @param {Number} ms
         * @returns {String}
         */
        function formatMs(ms) {
            var value = Number(ms) || 0,
                parts = value.toFixed(3).split('.');

            return parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + parts[1] + ' ms';
        }

        /**
         * @param {String} text
         * @param {Boolean} numeric
         * @returns {HTMLElement}
         */
        function cell(text, numeric) {
            var td = document.createElement('td');

            td.textContent = text === null || text === undefined ? '-' : String(text);

            if (numeric) {
                td.className = 'mp-profiler__td--num';
            }

            return td;
        }

        /**
         * Self time, shaded by magnitude.
         *
         * Self rather than Time on purpose: Time is inclusive, so the root is by definition the column
         * maximum and every ancestor of a hot path would shade dark - encoding tree depth more than
         * cost. Self is exclusive, so the colour points at code worth changing.
         *
         * The scale is square-root because profiler data is heavily skewed: on a real request the
         * values span 0.002ms to 502ms, and a linear ramp leaves everything under ~25ms white.
         *
         * @param {Number} value
         * @returns {HTMLElement}
         */
        function heatCell(value) {
            var td = cell(value.toFixed(3), true);

            shade(td, value, maxSelf);

            return td;
        }

        /**
         * The duration that counts as fully hot in the timeline.
         *
         * Two bounds, and both are needed:
         *
         * The *maximum* is wrong on its own. A span's duration is inclusive, so the root is by
         * definition the largest and every ancestor of a slow path is large with it; scaling against it
         * paints the root red and leaves the rest uniformly pale - colour encoding depth rather than
         * cost, the trap heatCell() sidesteps by using Self. Spans have no exclusive figure, so the
         * 95th percentile is used instead and the slowest few saturate.
         *
         * The *percentile* is wrong on its own too. On a run of mostly sub-millisecond spans p95 lands
         * around 2ms, and a 2ms cache read comes out as red as a 700ms request - heat with nothing
         * behind it. So the ceiling never drops below a tenth of the wall clock: a span worth under
         * 10% of the request is not what anyone should look at first, whatever its neighbours cost.
         *
         * @returns {Number}
         */
        function spanHeatCeiling() {
            var wall = meta.wall_ms || meta.total_ms || 0,
                floor = wall * 0.1,
                sorted,
                index;

            if (!spans.length) {
                return 0;
            }

            sorted = spans.map(function (span) {
                return span.dur_ms || 0;
            }).sort(function (a, b) {
                return a - b;
            });

            index = Math.floor(sorted.length * 0.95);

            return Math.max(sorted[Math.min(index, sorted.length - 1)] || 0, floor);
        }

        /**
         * Paint an element on the pale-amber-to-deep-red ramp, shared by the Self column and the
         * timeline's duration column so the two views mean the same thing by the same colour.
         *
         * The scale is square-root because profiler data is heavily skewed: on a real request the
         * values span 0.002ms to 502ms, and a linear ramp leaves everything under ~25ms white.
         *
         * @param {HTMLElement} element
         * @param {Number} value
         * @param {Number} max Value that counts as fully saturated.
         * @returns {void}
         */
        function shade(element, value, max) {
            var intensity,
                mix;

            if (!(max > 0) || !(value > 0)) {
                return;
            }

            intensity = Math.min(1, Math.sqrt(value / max));

            /**
             * @param {Number} from
             * @param {Number} to
             * @returns {Number}
             */
            mix = function (from, to) {
                return Math.round(from + (to - from) * intensity);
            };

            /* Pale amber -> deep red. */
            element.style.backgroundColor = 'rgb(' +
                mix(255, 198) + ',' + mix(243, 40) + ',' + mix(205, 40) + ')';

            /* Past this point the background is too dark for the default text. */
            if (intensity > 0.6) {
                element.classList.add('mp-profiler__td--hot');
            }
        }

        /**
         * First column: indentation, a toggle when the row has children, then the label.
         *
         * @param {Object} row
         * @returns {HTMLElement}
         */
        /**
         * Split a statement into [type, text] pairs.
         *
         * Deliberately small: enough to make shape visible at a glance - where the keywords are,
         * which literals are inline, which values are still placeholders - and not a SQL parser.
         * Anything unmatched falls through as plain text, so a dialect this does not know about
         * renders uncoloured rather than mangled.
         *
         * @param {String} sql
         * @returns {Array}
         */
        function tokenizeSql(sql) {
            var pattern = new RegExp(
                    '(--[^\\n]*|/\\*[\\s\\S]*?\\*/)' +           /* 1 comment */
                    '|(\'(?:[^\']|\'\')*\'|"(?:[^"]|"")*")' +    /* 2 string  */
                    '|(`[^`]*`)' +                               /* 3 quoted identifier */
                    '|(\\?|:[A-Za-z_][A-Za-z0-9_]*)' +           /* 4 placeholder */
                    '|(\\b\\d+(?:\\.\\d+)?\\b)' +                /* 5 number */
                    '|(\\b(?:' + SQL_KEYWORDS.join('|') + ')\\b)', /* 6 keyword */
                    'gi'
                ),
                types = [null, 'comment', 'string', 'ident', 'placeholder', 'number', 'keyword'],
                tokens = [],
                last = 0,
                match,
                i;

            while ((match = pattern.exec(sql)) !== null) {
                if (match.index > last) {
                    tokens.push(['plain', sql.slice(last, match.index)]);
                }

                for (i = 1; i < types.length; i++) {
                    if (match[i] !== undefined) {
                        tokens.push([types[i], match[i]]);
                        break;
                    }
                }

                last = pattern.lastIndex;
            }

            if (last < sql.length) {
                tokens.push(['plain', sql.slice(last)]);
            }

            return tokens;
        }

        /**
         * Highlighted statement, built as element nodes.
         *
         * textContent throughout, never innerHTML: this is attacker-influenced text arriving from a
         * recorded report, and the rest of this viewer sets no HTML either.
         *
         * @param {String} sql
         * @returns {HTMLElement}
         */
        function renderSql(sql) {
            var pre = document.createElement('pre'),
                body;

            pre.className = 'mp-profiler__sql-text';

            /* A search request body is compact JSON, cut at the tail when long; the cut one stays as is. */
            if (sql.charAt(0) === '{') {
                try {
                    body = JSON.stringify(JSON.parse(sql), null, 2);
                } catch (e) {
                    body = sql;
                }
                pre.textContent = body;

                return pre;
            }

            tokenizeSql(sql).forEach(function (token) {
                var node = document.createElement('span');

                node.className = 'mp-profiler__sql-' + token[0];
                node.textContent = token[1];
                pre.appendChild(node);
            });

            return pre;
        }

        /**
         * Identical statements collapse into one block, so a row with 21 calls of the same query
         * reads as one query rather than 21 copies to scroll past.
         *
         * @param {Array} calls
         * @returns {Array}
         */
        function groupCalls(calls) {
            var groups = [],
                byKey = {};

            calls.forEach(function (call) {
                var key = call.sql + ' ' + (call.binds || []).join('');

                if (!byKey[key]) {
                    byKey[key] = {
                        sql: call.sql,
                        binds: call.binds || [],
                        stack: call.stack || null,
                        count: 0,
                        total: 0,
                        slowest: 0
                    };
                    groups.push(byKey[key]);
                }

                byKey[key].count++;
                byKey[key].total += call.dur_ms || 0;
                if ((call.dur_ms || 0) > byKey[key].slowest) {
                    byKey[key].slowest = call.dur_ms || 0;
                }
            });

            return groups.sort(function (a, b) {
                return b.total - a.total;
            });
        }

        /**
         * @returns {void}
         */
        function closeSql() {
            el.sql.hidden = true;
            el.sql.textContent = '';
        }

        /**
         * @param {Array} groups
         * @returns {HTMLElement}
         */
        function sqlSummary(groups) {
            var calls = 0,
                total = 0,
                slowest = 0,
                summary = document.createElement('div');

            groups.forEach(function (group) {
                calls += group.count;
                total += group.total;
                if (group.slowest > slowest) {
                    slowest = group.slowest;
                }
            });

            summary.className = 'mp-profiler__sql-summary';
            summary.textContent = calls + (calls === 1 ? ' call' : ' calls') +
                '  ·  ' + formatMs(total) + ' total' +
                '  ·  ' + formatMs(slowest) + ' slowest' +
                (groups.length > 1 ? '  ·  ' + groups.length + ' distinct statements' : '');

            return summary;
        }

        /**
         * @param {Object} group
         * @param {Boolean} withCount
         * @returns {HTMLElement}
         */
        function sqlBlock(group, withCount) {
            var block = document.createElement('div'),
                head = document.createElement('div'),
                params;

            block.className = 'mp-profiler__sql-block';

            if (withCount) {
                head.className = 'mp-profiler__sql-count';
                head.textContent = '×' + group.count + '  ·  ' + formatMs(group.total) +
                    (group.count > 1 ? '  ·  ' + formatMs(group.slowest) + ' slowest' : '');
                block.appendChild(head);
            }

            block.appendChild(renderSql(group.sql));

            if (group.binds && group.binds.length) {
                params = document.createElement('div');
                params.className = 'mp-profiler__sql-params';
                group.binds.forEach(function (bind) {
                    var chip = document.createElement('span');

                    chip.className = 'mp-profiler__sql-param';
                    chip.textContent = bind;
                    params.appendChild(chip);
                });
                block.appendChild(params);
            }

            /* Present only for reports recorded by a future MAGE_PROFILER_SQL=full. */
            if (group.stack && group.stack.length) {
                block.appendChild(sqlStack(group.stack));
            }

            return block;
        }

        /**
         * @param {Array} frames
         * @returns {HTMLElement}
         */
        function sqlStack(frames) {
            var wrap = document.createElement('pre');

            wrap.className = 'mp-profiler__sql-stack';
            wrap.textContent = frames.join('\n');

            return wrap;
        }

        /**
         * @param {String} text
         * @param {HTMLElement} button
         * @returns {void}
         */
        function copySql(text, button) {
            var area,
                done = function () {
                    button.textContent = 'Copied';
                    window.setTimeout(function () {
                        button.textContent = 'Copy';
                    }, 1500);
                };

            if (window.navigator.clipboard && window.navigator.clipboard.writeText) {
                window.navigator.clipboard.writeText(text).then(done, function () {
                    button.textContent = 'Press Ctrl+C';
                });

                return;
            }

            /* Admin is same-origin over TLS in practice, but a plain-HTTP dev host has no clipboard API. */
            area = document.createElement('textarea');
            area.value = text;
            area.setAttribute('readonly', 'readonly');
            area.className = 'mp-profiler__sql-copy-buffer';
            el.sql.appendChild(area);
            area.select();
            try {
                document.execCommand('copy');
                done();
            } catch (e) {
                button.textContent = 'Press Ctrl+C';
            }
            el.sql.removeChild(area);
        }

        /**
         * Show the statements recorded for one timer id, or for one timeline span.
         *
         * @param {String} title
         * @param {Array} calls
         * @returns {void}
         */
        function openSql(title, calls) {
            var groups = groupCalls(calls),
                panel = document.createElement('div'),
                head = document.createElement('div'),
                heading = document.createElement('span'),
                actions = document.createElement('div'),
                copy = document.createElement('button'),
                close = document.createElement('button'),
                body = document.createElement('div'),
                backdrop = document.createElement('div');

            if (!el.sql || !groups.length) {
                return;
            }

            backdrop.className = 'mp-profiler__sql-backdrop';
            backdrop.addEventListener('click', closeSql);

            heading.className = 'mp-profiler__sql-title';
            heading.textContent = title;

            copy.type = 'button';
            copy.className = 'mp-profiler__sql-action';
            copy.textContent = 'Copy';
            copy.addEventListener('click', function () {
                /* The raw statements, not the highlighted markup - this is meant to be pasted. */
                copySql(groups.map(function (group) {
                    return group.sql;
                }).join(';\n\n'), copy);
            });

            close.type = 'button';
            close.className = 'mp-profiler__sql-action mp-profiler__sql-close';
            close.textContent = '×';
            close.setAttribute('aria-label', 'Close');
            close.addEventListener('click', closeSql);

            actions.className = 'mp-profiler__sql-actions';
            actions.appendChild(copy);
            actions.appendChild(close);

            head.className = 'mp-profiler__sql-head';
            head.appendChild(heading);
            head.appendChild(actions);

            body.className = 'mp-profiler__sql-body';
            body.appendChild(sqlSummary(groups));
            groups.forEach(function (group) {
                body.appendChild(sqlBlock(group, groups.length > 1 || group.count > 1));
            });

            panel.className = 'mp-profiler__sql-panel';
            panel.setAttribute('role', 'dialog');
            panel.setAttribute('aria-label', title);
            panel.appendChild(head);
            panel.appendChild(body);

            el.sql.textContent = '';
            el.sql.appendChild(backdrop);
            el.sql.appendChild(panel);
            el.sql.hidden = false;
            close.focus();
        }

        /**
         * Index the captured statements by timer id.
         *
         * Row ids and span ids are the same full path, so a table row - which is an aggregate of
         * many calls - finds every one of its statements with a single lookup. Stays empty for a
         * report recorded without capture, which is what makes every affordance conditional.
         *
         * @returns {void}
         */
        /**
         * A search request body rides the span as `query` (MAGE_PROFILER_SEARCH=query); it is shown
         * where a statement is.
         *
         * @param {Object} span
         * @returns {Object}
         */
        function withStatement(span) {
            return span.sql ? span : Object.assign({}, span, { sql: span.query });
        }

        function indexSql() {
            sqlById = {};

            spans.forEach(function (span) {
                if (!span.sql && !span.query) {
                    return;
                }

                if (!sqlById[span.id]) {
                    sqlById[span.id] = [];
                }
                sqlById[span.id].push(withStatement(span));
            });
        }

        function nameCell(row) {
            var td = document.createElement('td'),
                label = document.createElement('span'),
                toggle;

            td.className = 'mp-profiler__name mp-profiler__name--tree';
            td.style.paddingLeft = 8 + row.depth * 18 + 'px';

            if (row.hasChildren) {
                toggle = document.createElement('button');
                toggle.type = 'button';
                toggle.className = 'mp-profiler__toggle';
                toggle.textContent = collapsed[row.index] ? '▸' : '▾';
                toggle.setAttribute('aria-expanded', collapsed[row.index] ? 'false' : 'true');
                toggle.setAttribute('aria-label', row.name);
                td.appendChild(toggle);

                /*
                 * The handler sits on the cell, not the button, so the arrow and the label are one
                 * target. A click on the button - including keyboard Enter/Space, which fire a click -
                 * bubbles up to here, so it still toggles exactly once.
                 */
                td.classList.add('mp-profiler__name--clickable');
                td.addEventListener('click', function () {
                    if (collapsed[row.index]) {
                        delete collapsed[row.index];
                    } else {
                        collapsed[row.index] = true;
                    }
                    render();
                });
            } else {
                toggle = document.createElement('span');
                toggle.className = 'mp-profiler__toggle mp-profiler__toggle--leaf';
                toggle.textContent = '';
                td.appendChild(toggle);
            }

            label.className = 'mp-profiler__label';
            label.textContent = row.name;
            label.title = row.id;
            td.appendChild(label);

            /*
             * Only when this run was recorded with MAGE_PROFILER_SQL=query. A parent row keeps its
             * toggle: the arrow folds the subtree, the label opens the statement, and the label
             * handler stops the click before the cell-level toggle sees it.
             */
            if (sqlById[row.id]) {
                label.classList.add('mp-profiler__label--sql');
                label.title = row.id + '\nClick to see the statement';
                label.addEventListener('click', function (event) {
                    event.stopPropagation();
                    openSql(row.id, sqlById[row.id]);
                });
            }

            return td;
        }

        /**
         * @returns {void}
         */
        function renderTable() {
            var list = visibleRows(),
                fragment = document.createDocumentFragment(),
                cut = hiding(),
                highlight = filtering(),
                matched = 0;

            list.forEach(function (row) {
                var tr = document.createElement('tr'),
                    match = isMatch(row);

                if (row.hasChildren) {
                    tr.className = 'mp-profiler__row--parent';
                }

                if (highlight && match) {
                    matched++;
                    tr.classList.add('mp-profiler__row--match');
                } else if (cut) {
                    /* Survived only as a match's parent - shown for the path, not for itself. */
                    tr.classList.add('mp-profiler__row--ancestor');
                }

                tr.appendChild(nameCell(row));
                tr.appendChild(cell(row.cnt, true));
                tr.appendChild(cell(row.time_ms.toFixed(3), true));
                tr.appendChild(heatCell(row.self_ms));
                tr.appendChild(cell(row.avg_ms.toFixed(3), true));
                tr.appendChild(cell(row.emalloc_kb.toFixed(2), true));
                tr.appendChild(cell(row.realmem_kb.toFixed(2), true));
                tr.appendChild(cell(row.pct === null ? '-' : row.pct.toFixed(1), true));
                fragment.appendChild(tr);
            });

            el.body.textContent = '';
            el.body.appendChild(fragment);
            el.empty.hidden = list.length > 0;
            el.table.hidden = list.length === 0;
            renderCount(highlight ? matched : list.length, rows.length, 'timers', true, highlight);
        }

        /**
         * @returns {void}
         */
        function renderLegend() {
            var seen = {},
                fragment = document.createDocumentFragment();

            spans.forEach(function (span) {
                seen[category(span)] = true;
            });

            Object.keys(seen).sort().forEach(function (name) {
                var item = document.createElement('span'),
                    swatch = document.createElement('i'),
                    text = document.createElement('span');

                item.className = 'mp-profiler__legend-item';
                swatch.className = 'mp-profiler__swatch mp-profiler__swatch--' + name;
                text.textContent = name;
                item.appendChild(swatch);
                item.appendChild(text);
                fragment.appendChild(item);
            });

            el.legend.textContent = '';
            el.legend.appendChild(fragment);
        }

        /**
         * @param {Number} wall
         * @returns {void}
         */
        function renderAxis(wall) {
            var fragment = document.createDocumentFragment(),
                i,
                tick;

            for (i = 0; i <= 4; i++) {
                tick = document.createElement('span');
                tick.className = 'mp-profiler__tick';
                tick.style.left = i * 25 + '%';
                tick.textContent = (wall * i / 4).toFixed(0) + ' ms';
                fragment.appendChild(tick);
            }

            el.axis.textContent = '';
            el.axis.appendChild(fragment);
        }

        /**
         * One row per span, ordered by start, indented by depth.
         *
         * The axis uses wall_ms (first start to last end), NOT total_ms (the sum of root timers, which
         * the % column is a share of). Under php-fpm the two nearly agree; a CLI run has several
         * sequential roots and they diverge sharply.
         *
         * @returns {void}
         */
        function renderTimeline() {
            var wall = meta.wall_ms || meta.total_ms || 1,
                highlight = filtering(),
                cut = hiding(),
                /* Bars are indented too, so hiding a parent orphans its children here just as badly. */
                keep = cut ? matchClosure(spans, isSpanMatch) : null,
                fragment = document.createDocumentFragment(),
                shown = 0,
                matched = 0;

            renderLegend();
            renderAxis(wall);

            spans.forEach(function (span, index) {
                var row, label, track, bar, duration, width, match = isSpanMatch(span);

                if (keep && !keep[index]) {
                    return;
                }
                shown++;
                if (highlight && match) {
                    matched++;
                }

                row = document.createElement('div');
                row.className = 'mp-profiler__tl-row';
                if (highlight) {
                    row.classList.add(match ? 'mp-profiler__tl-row--match' : 'mp-profiler__tl-row--dim');
                }

                label = document.createElement('span');
                label.className = 'mp-profiler__tl-label';
                label.style.paddingLeft = 4 + span.depth * 12 + 'px';
                label.textContent = span.name;
                label.title = span.id + '\n' + span.start_ms.toFixed(3) + ' ms + ' +
                    span.dur_ms.toFixed(3) + ' ms';

                /* One bar is one call, so the popup shows that call rather than the timer's total. */
                if (span.sql || span.query) {
                    label.classList.add('mp-profiler__label--sql');
                    label.addEventListener('click', function () {
                        openSql(span.id, [withStatement(span)]);
                    });
                }

                track = document.createElement('span');
                track.className = 'mp-profiler__tl-track';

                bar = document.createElement('span');
                bar.className = 'mp-profiler__tl-bar mp-profiler__tl-bar--' + category(span);
                if (span.truncated) {
                    bar.classList.add('mp-profiler__tl-bar--truncated');
                }
                width = span.dur_ms / wall * 100;
                bar.style.left = span.start_ms / wall * 100 + '%';
                /* Floor the width so a sub-millisecond span is still visible. */
                bar.style.width = Math.max(width, 0.15) + '%';
                bar.title = label.title;

                duration = document.createElement('span');
                duration.className = 'mp-profiler__tl-dur';
                duration.textContent = formatMs(span.dur_ms);
                shade(duration, span.dur_ms, heatCeiling);

                track.appendChild(bar);
                row.appendChild(label);
                row.appendChild(track);
                row.appendChild(duration);
                fragment.appendChild(row);
            });

            el.tlRows.textContent = '';
            el.tlRows.appendChild(fragment);
            el.empty.hidden = shown > 0;
            /* No memory clause: this view never reads the memory slider. */
            renderCount(highlight ? matched : shown, spans.length, 'spans', false, highlight);
        }

        /**
         * @returns {void}
         */
        function render() {
            var timelineMode = mode() === 'timeline',
                treeMode = !timelineMode;

            el.expand.disabled = !treeMode;
            el.collapse.disabled = !treeMode;

            el.table.hidden = timelineMode;
            el.timeline.hidden = !timelineMode;

            renderSortIndicators();

            if (timelineMode) {
                renderTimeline();
            } else {
                renderTable();
            }
        }

        /**
         * Every control back to how a run looks the moment it loads. Deliberately does not render, so
         * a caller that is about to render anyway - the initial load - does not paint twice.
         *
         * The run selection is not a control here: resetting the view you are looking at should not
         * throw away which run you chose to look at.
         *
         * @returns {void}
         */
        function resetControls() {
            sortKey = null;
            sortDir = -1;
            collapsed = {};
            el.filter.value = '';
            el.time.value = 0;
            el.mem.value = 0;
            el.timeOut.textContent = '0';
            el.memOut.textContent = '0';

            if (el.showAll) {
                el.showAll.checked = true;
            }

            setMode('tree');
        }

        /**
         * How much of the run survived the filters, and which filters did the cutting.
         *
         * Both callers already know their count, so nothing is re-counted here. The denominators
         * differ by view: the table filters aggregate rows, the timeline filters individual spans.
         *
         * @param {Number} shown Entries matched when filtering, entries rendered otherwise.
         * @param {Number} total Entries in the run.
         * @param {String} unit `timers` for the table, `spans` for the timeline.
         * @param {Boolean} withMemory Whether the caller applied the memory filter - the timeline does not.
         * @param {Boolean} matching Whether $shown is a match count rather than a render count.
         * @returns {void}
         */
        function renderCount(shown, total, unit, withMemory, matching) {
            var f = filters(),
                parts = [];

            if (!el.count) {
                return;
            }

            /* No run loaded, or a failed load - say nothing rather than "0 of 0". */
            if (!total) {
                el.count.textContent = '';

                return;
            }

            if (!matching) {
                parts.push(shown === total
                    ? total + ' ' + unit
                    : 'showing ' + shown + ' of ' + total + ' ' + unit);
            } else {
                parts.push(showAll()
                    ? shown + ' matches highlighted of ' + total + ' ' + unit
                    : shown + ' matching of ' + total + ' ' + unit + ' (parents kept for context)');
            }

            if (f.needle) {
                parts.push('filter "' + el.filter.value + '"');
            }
            if (f.minTime > 0) {
                parts.push('min ' + f.minTime + ' ms');
            }
            if (withMemory && f.minMem > 0) {
                parts.push('min ' + f.minMem + ' KB');
            }

            el.count.textContent = parts.join('  |  ');
        }

        /**
         * @returns {void}
         */
        function renderMeta() {
            /*
             * Deliberately not shown, though both are recorded and still used elsewhere:
             *   wall_ms - equals total_ms on every php-fpm request, where the whole run nests under
             *             the single `magento` root. The timeline axis still reads it (renderTimeline)
             *             because on CLI, with many sequential roots, total_ms overruns the clock.
             *   calls   - spans + dropped, so it only differs from the run label's count when the
             *             span cap was hit, and that case already prints its own clause below.
             */
            var parts = [
                meta.ts,
                meta.sapi,
                meta.label,
                meta.total_ms + ' ms',
                meta.timers + ' timers'
            ];

            if (meta.dropped) {
                parts.push(meta.dropped + ' spans dropped (cap reached)');
            }
            parts.push('peak ' + meta.peak_real_mb + ' MB', 'pid ' + meta.pid);

            el.meta.textContent = parts.join('  |  ');
        }

        /**
         * @param {String} file
         * @returns {void}
         */
        function load(file) {
            $.ajax({
                url: config.dataUrl,
                /*
                 * Explicit: lib/web/mage/backend/bootstrap.js does $.ajaxSetup({type: 'POST'}) for the
                 * whole admin, and the Data controller is HttpGetActionInterface, so inheriting that
                 * default gets the request rejected with a 404 before the controller ever runs.
                 */
                type: 'GET',
                data: { file: file },
                dataType: 'json',
                showLoader: true
            }).done(function (report) {
                if (!report || !report.rows) {
                    el.meta.textContent = '';
                    rows = [];
                    spans = [];
                    maxSelf = 0;
                    heatCeiling = 0;
                    render();

                    return;
                }

                closeSql();

                rows = report.rows;
                spans = report.spans || [];
                meta = report.meta || {};
                buildTree(rows);
                buildSpanTree(spans);
                indexSql();

                /* Fixed to the report, not the visible subset, so filtering never re-colours a row. */
                maxSelf = rows.reduce(function (max, row) {
                    return row.self_ms > max ? row.self_ms : max;
                }, 0);

                heatCeiling = spanHeatCeiling();

                renderMeta();

                /*
                 * Every capture carries spans now. Reports recorded before that change, or with
                 * MAGE_PROFILER_MAX_SPANS=0, do not - so the control still degrades rather than
                 * rendering an empty chart.
                 */
                el.timelineRadio.disabled = !spans.length;
                el.timelineLabel.title = spans.length
                    ? ''
                    : 'This report has no spans (recorded with MAGE_PROFILER_MAX_SPANS=0, or before ' +
                        'spans were always captured).';
                el.timelineLabel.classList.toggle('mp-profiler__mode--disabled', !spans.length);

                el.time.max = Math.ceil(Math.max.apply(null, rows.map(function (r) {
                    return r.time_ms;
                })) || 1);
                el.mem.max = Math.ceil(Math.max.apply(null, rows.map(function (r) {
                    return r.emalloc_kb;
                })) || 1);
                resetControls();

                render();
            }).fail(function () {
                el.meta.textContent = '';
                rows = [];
                spans = [];
                maxSelf = 0;
                heatCeiling = 0;
                render();
            });
        }

        /**
         * Turns the run <select> into a type-to-filter combobox.
         *
         * The native control stays in the DOM and keeps holding the value: picking an option writes
         * to it and dispatches change, so load() is still reached through the single listener below.
         * Run labels are derived from REQUEST_URI, so every node here is written with textContent -
         * the highlight is appended as an element, never assembled as markup.
         *
         * @returns {void}
         */
        function buildRunCombobox() {
            var labels = config.labels || {},
                maxResults = 200,
                listId = 'mp-profiler-run-list',
                options = Array.prototype.map.call(el.run.options, function (option) {
                    return {
                        value: option.value,
                        label: option.textContent,
                        lower: option.textContent.toLowerCase()
                    };
                }),
                wrapper = document.createElement('div'),
                trigger = document.createElement('button'),
                panel = document.createElement('div'),
                search = document.createElement('input'),
                list = document.createElement('ul'),
                nodes = [],
                matches = [],
                active = -1,
                isOpen = false;

            wrapper.className = 'mp-profiler__combo';

            trigger.type = 'button';
            trigger.className = 'mp-profiler__combo-trigger';
            trigger.setAttribute('role', 'combobox');
            trigger.setAttribute('aria-haspopup', 'listbox');
            trigger.setAttribute('aria-expanded', 'false');
            trigger.setAttribute('aria-controls', listId);

            panel.className = 'mp-profiler__combo-panel';
            panel.hidden = true;

            search.type = 'text';
            search.className = 'mp-profiler__combo-search admin__control-text';
            search.placeholder = labels.search || 'Search runs…';
            search.setAttribute('aria-autocomplete', 'list');
            search.setAttribute('aria-controls', listId);

            list.className = 'mp-profiler__combo-list';
            list.id = listId;
            list.setAttribute('role', 'listbox');

            panel.appendChild(search);
            panel.appendChild(list);
            wrapper.appendChild(trigger);
            wrapper.appendChild(panel);
            el.run.parentNode.insertBefore(wrapper, el.run);

            /* Kept in the DOM as the value holder, but out of the layout and out of the tab order. */
            el.run.hidden = true;
            el.run.setAttribute('tabindex', '-1');
            el.run.setAttribute('aria-hidden', 'true');

            /**
             * Every span of the label covered by a search token, merged so overlapping tokens do not
             * produce nested marks.
             *
             * @param {String} lower
             * @param {Array} tokens
             * @returns {Array}
             */
            function matchRanges(lower, tokens) {
                var ranges = [],
                    merged = [];

                tokens.forEach(function (token) {
                    var from = lower.indexOf(token);

                    while (from !== -1) {
                        ranges.push([from, from + token.length]);
                        from = lower.indexOf(token, from + 1);
                    }
                });

                ranges.sort(function (a, b) {
                    return a[0] - b[0];
                }).forEach(function (range) {
                    var last = merged[merged.length - 1];

                    if (last && range[0] <= last[1]) {
                        last[1] = Math.max(last[1], range[1]);
                    } else {
                        merged.push([range[0], range[1]]);
                    }
                });

                return merged;
            }

            /**
             * @param {HTMLElement} node
             * @param {Object} option
             * @param {Array} tokens
             * @returns {void}
             */
            function appendLabel(node, option, tokens) {
                var cursor = 0;

                matchRanges(option.lower, tokens).forEach(function (range) {
                    var hit = document.createElement('mark');

                    if (range[0] > cursor) {
                        node.appendChild(document.createTextNode(option.label.slice(cursor, range[0])));
                    }

                    hit.className = 'mp-profiler__combo-hit';
                    hit.textContent = option.label.slice(range[0], range[1]);
                    node.appendChild(hit);
                    cursor = range[1];
                });

                node.appendChild(document.createTextNode(option.label.slice(cursor)));
            }

            /**
             * @param {Number} index
             * @returns {void}
             */
            function setActive(index) {
                active = index;
                nodes.forEach(function (node, i) {
                    node.classList.toggle('mp-profiler__combo-option--active', i === index);
                });

                if (nodes[index]) {
                    search.setAttribute('aria-activedescendant', nodes[index].id);
                    nodes[index].scrollIntoView({ block: 'nearest' });
                } else {
                    search.removeAttribute('aria-activedescendant');
                }
            }

            /**
             * @param {String} query
             * @returns {void}
             */
            function renderList(query) {
                var tokens = query.toLowerCase().split(/\s+/).filter(Boolean),
                    note;

                matches = options.filter(function (option) {
                    return tokens.every(function (token) {
                        return option.lower.indexOf(token) !== -1;
                    });
                });

                nodes = [];
                list.textContent = '';

                if (!matches.length) {
                    note = document.createElement('li');
                    note.className = 'mp-profiler__combo-note';
                    note.textContent = labels.noMatches || 'No runs match.';
                    list.appendChild(note);
                    setActive(-1);

                    return;
                }

                matches.slice(0, maxResults).forEach(function (option, index) {
                    var item = document.createElement('li');

                    item.className = 'mp-profiler__combo-option';
                    item.id = listId + '-' + index;
                    item.setAttribute('role', 'option');
                    item.setAttribute('data-value', option.value);
                    item.setAttribute('aria-selected', option.value === el.run.value ? 'true' : 'false');

                    if (option.value === el.run.value) {
                        item.classList.add('mp-profiler__combo-option--selected');
                    }

                    appendLabel(item, option, tokens);
                    list.appendChild(item);
                    nodes.push(item);
                });

                if (matches.length > nodes.length) {
                    note = document.createElement('li');
                    note.className = 'mp-profiler__combo-note';
                    note.textContent = (labels.truncated || 'Showing the first %1 of %2 runs - refine your search.')
                        .replace('%1', nodes.length)
                        .replace('%2', matches.length);
                    list.appendChild(note);
                }

                setActive(0);
            }

            /**
             * The trigger shows what the native select holds, so a programmatic change stays visible.
             *
             * @returns {void}
             */
            function syncTrigger() {
                var current = el.run.options[el.run.selectedIndex],
                    label = current ? current.textContent : '';

                trigger.textContent = label;
                trigger.title = label;
            }

            /**
             * @param {Event} event
             * @returns {void}
             */
            function onDocumentMouseDown(event) {
                if (!wrapper.contains(event.target)) {
                    closePanel(false);
                }
            }

            /**
             * @returns {void}
             */
            function openPanel() {
                if (isOpen) {
                    return;
                }

                isOpen = true;
                panel.hidden = false;
                trigger.setAttribute('aria-expanded', 'true');
                search.value = '';
                renderList('');
                document.addEventListener('mousedown', onDocumentMouseDown);
                search.focus();
            }

            /**
             * @param {Boolean} focusTrigger
             * @returns {void}
             */
            function closePanel(focusTrigger) {
                if (!isOpen) {
                    return;
                }

                isOpen = false;
                panel.hidden = true;
                trigger.setAttribute('aria-expanded', 'false');
                document.removeEventListener('mousedown', onDocumentMouseDown);

                if (focusTrigger) {
                    trigger.focus();
                }
            }

            /**
             * @param {String} value
             * @returns {void}
             */
            function choose(value) {
                var changed = value !== el.run.value;

                closePanel(true);

                if (!changed) {
                    return;
                }

                el.run.value = value;
                syncTrigger();
                el.run.dispatchEvent(new Event('change'));
            }

            trigger.addEventListener('click', function (event) {
                /*
                 * Picking an option hides the panel from inside that click's own handler, and Chrome
                 * then delivers the rest of the gesture to the wrapper's remaining child - this
                 * button - as a second trusted click carrying the *option's* coordinates. Acting on
                 * it reopens the list the selection just closed.
                 *
                 * A real pointer click on the trigger always lands inside the trigger. Keyboard
                 * activation (Enter/Space) reports detail 0 and no useful coordinates, so it is let
                 * through untouched.
                 */
                if (event.detail) {
                    var rect = trigger.getBoundingClientRect();

                    if (event.clientX < rect.left || event.clientX > rect.right
                        || event.clientY < rect.top || event.clientY > rect.bottom) {
                        return;
                    }
                }

                if (isOpen) {
                    closePanel(true);
                } else {
                    openPanel();
                }
            });

            trigger.addEventListener('keydown', function (event) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    openPanel();
                }
            });

            search.addEventListener('input', function () {
                renderList(search.value);
            });

            search.addEventListener('keydown', function (event) {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();

                    if (nodes.length) {
                        setActive((active + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % nodes.length);
                    }
                } else if (event.key === 'Home') {
                    event.preventDefault();
                    setActive(nodes.length ? 0 : -1);
                } else if (event.key === 'End') {
                    event.preventDefault();
                    setActive(nodes.length - 1);
                } else if (event.key === 'Enter') {
                    event.preventDefault();

                    if (nodes[active]) {
                        choose(nodes[active].getAttribute('data-value'));
                    }
                } else if (event.key === 'Escape') {
                    /* The document-level handler closes the SQL panel; this Escape is not for it. */
                    event.stopPropagation();
                    closePanel(true);
                } else if (event.key === 'Tab') {
                    closePanel(false);
                }
            });

            list.addEventListener('click', function (event) {
                var item = event.target.closest('.mp-profiler__combo-option');

                if (item) {
                    choose(item.getAttribute('data-value'));
                }
            });

            list.addEventListener('mousemove', function (event) {
                var item = event.target.closest('.mp-profiler__combo-option');

                if (item) {
                    setActive(nodes.indexOf(item));
                }
            });

            el.run.addEventListener('change', syncTrigger);

            syncTrigger();
        }

        runs.forEach(function (run) {
            var option = document.createElement('option');

            option.value = run.file;
            /* textContent, not innerHTML: the label is derived from the request URI. */
            option.textContent = [
                run.ts, run.sapi, run.label, (run.total_ms || 0) + ' ms'
            ].join(' — ') + (run.timers ? '  ·  ' + run.timers + ' timers' : '');
            el.run.appendChild(option);
        });

        buildRunCombobox();

        el.run.addEventListener('change', function () {
            load(el.run.value);
        });

        el.filter.addEventListener('input', render);

        Array.prototype.forEach.call(
            document.querySelectorAll('input[name="mp-profiler-mode"]'),
            function (input) {
                input.addEventListener('change', render);
            }
        );

        if (el.showAll) {
            el.showAll.addEventListener('change', render);
        }

        el.time.addEventListener('input', function () {
            el.timeOut.textContent = el.time.value;
            render();
        });

        el.mem.addEventListener('input', function () {
            el.memOut.textContent = el.mem.value;
            render();
        });

        el.expand.addEventListener('click', function () {
            collapsed = {};
            render();
        });

        if (el.reset) {
            el.reset.addEventListener('click', function () {
                resetControls();
                render();
            });
        }

        el.collapse.addEventListener('click', function () {
            collapsed = {};
            /* Collapse every parent except the roots, so the top level stays readable. */
            rows.forEach(function (row) {
                if (row.hasChildren && row.depth > 0) {
                    collapsed[row.index] = true;
                }
            });
            render();
        });

        headers.forEach(function (header) {
            header.th.addEventListener('click', function () {
                if (sortKey === header.key) {
                    sortDir = -sortDir;
                } else {
                    sortKey = header.key;
                    sortDir = -1;
                }
                render();
            });
        });

        document.addEventListener('keydown', function (event) {
            if (event.key === 'Escape' && el.sql && !el.sql.hidden) {
                closeSql();
            }
        });

        if (config.file && runs.some(function (run) { return run.file === config.file; })) {
            el.run.value = config.file;
            el.run.dispatchEvent(new Event('change'));
        } else if (runs.length) {
            load(runs[0].file);
        }
    };
});
