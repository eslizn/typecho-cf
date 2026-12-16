/**
 * Typecho tags input component.
 *
 * Replaces a comma-separated text input with a tag-pill UI that supports
 * search suggestions from existing tags. Tags are NOT created until the
 * form is submitted — the backing hidden input holds the canonical
 * comma-separated value.
 *
 * Usage: <div data-tags-input="true" data-tags-api="/api/admin/tags-suggest">
 *          <input type="hidden" name="tags" value="foo,bar" />
 *        </div>
 *
 * Requires jQuery (loaded before this script).
 */
(function ($) {
  'use strict';

  function TagsInput(el) {
    var $el = $(el);
    var $hidden = $el.find('input[type=hidden]');
    var apiUrl = $el.data('tags-api') || '/api/admin/tags-suggest';
    var placeholder = $el.attr('data-placeholder') || '输入标签…';
    var tags = [];
    var suggestTimer;
    var activeSuggestIndex = -1;

    function splitTags(value) {
      return String(value || '')
        .split(/[,，]/)
        .map(function (t) { return t.trim(); })
        .filter(Boolean);
    }

    function addTag(value) {
      var added = false;
      splitTags(value).forEach(function (tag) {
        if (tags.indexOf(tag) === -1) {
          tags.push(tag);
          added = true;
        }
      });
      if (added) {
        renderPills();
        updateHidden();
        $hidden.trigger('change');
      }
      return added;
    }

    // Parse initial value
    var raw = ($hidden.val() || '').trim();
    if (raw) tags = splitTags(raw);

    // Build DOM
    $el.addClass('tag-input-area');
    var $pills = $('<span class="tag-pills"></span>').appendTo($el);
    var $input = $('<input type="text" class="tag-input text" autocomplete="off">')
      .attr('placeholder', placeholder)
      .appendTo($el);
    var $suggest = $('<div class="tag-suggestions"></div>').appendTo($el);

    function updateHidden() {
      $hidden.val(tags.join(','));
    }

    function hideSuggestions() {
      activeSuggestIndex = -1;
      $suggest.hide();
    }

    function highlightSuggestion(index) {
      var $items = $suggest.find('.tag-suggest-item');
      $items.removeClass('active');
      if (index >= 0 && index < $items.length) {
        activeSuggestIndex = index;
        $items.eq(index).addClass('active');
      } else {
        activeSuggestIndex = -1;
      }
    }

    function renderPills() {
      $pills.empty();
      tags.forEach(function (t, i) {
        $pills.append(
          $('<span class="tag-pill">')
            .text(t)
            .append($('<span class="tag-pill-remove">&times;</span>').on('click', function () {
              tags.splice(i, 1);
              renderPills();
              updateHidden();
              $hidden.trigger('change');
            }))
        );
      });
    }

    function showSuggestions(matches) {
      $suggest.empty();
      activeSuggestIndex = -1;
      if (!matches || !matches.length) { hideSuggestions(); return; }
      var toAdd = matches.filter(function (m) { return tags.indexOf(m) === -1; });
      if (!toAdd.length) { hideSuggestions(); return; }
      toAdd.forEach(function (m, idx) {
        $('<div class="tag-suggest-item">')
          .text(m)
          .on('mousedown', function (e) { e.preventDefault(); }) // prevent blur
          .on('mouseenter', function () { highlightSuggestion(idx); })
          .on('click', function () {
            addTag(m);
            $input.val('');
            hideSuggestions();
          })
          .appendTo($suggest);
      });
      $suggest.show();
    }

    function fetchSuggestions(q) {
      $.getJSON(apiUrl + '?q=' + encodeURIComponent(q), function (data) {
        showSuggestions(data);
      });
    }

    $input.on('input', function () {
      var val = $input.val();
      if (/[,，]/.test(val)) {
        addTag(val);
        $input.val('');
        hideSuggestions();
        return;
      }
      var q = val.trim();
      clearTimeout(suggestTimer);
      if (q.length < 1) { hideSuggestions(); return; }
      suggestTimer = setTimeout(function () { fetchSuggestions(q); }, 300);
    });

    $input.on('keydown', function (e) {
      var $items = $suggest.is(':visible') ? $suggest.find('.tag-suggest-item') : $();
      if (e.key === 'ArrowDown' && $items.length) {
        e.preventDefault();
        highlightSuggestion((activeSuggestIndex + 1) % $items.length);
        return;
      }
      if (e.key === 'ArrowUp' && $items.length) {
        e.preventDefault();
        highlightSuggestion(activeSuggestIndex <= 0 ? $items.length - 1 : activeSuggestIndex - 1);
        return;
      }
      if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
        e.preventDefault();
        if (e.key === 'Enter' && activeSuggestIndex >= 0 && $items.length) {
          addTag($items.eq(activeSuggestIndex).text());
        } else {
          addTag($input.val());
        }
        $input.val('');
        hideSuggestions();
      }
      if (e.key === 'Backspace' && !$input.val() && tags.length) {
        tags.pop();
        renderPills();
        updateHidden();
        $hidden.trigger('change');
      }
      if (e.key === 'Escape') { hideSuggestions(); }
    });

    $input.on('blur', function () {
      // Delay hiding suggestions so clicks register
      setTimeout(hideSuggestions, 150);
      // Flush any trailing text as a tag on blur
      addTag($input.val());
      $input.val('');
    });

    // Hide suggestions when clicking outside
    $(document).on('click.tagInput', function (e) {
      if (!$.contains($el[0], e.target)) { hideSuggestions(); }
    });

    // Init
    renderPills();
    updateHidden();
  }

  // Plugin
  $(function () {
    $('[data-tags-input]').each(function () {
      new TagsInput(this);
    });
  });
})(jQuery);
