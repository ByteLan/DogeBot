// Text from a page is untrusted. Keep it in plain_text, never markdown or URLs.
function clean(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu, ' ').replace(/\s+/gu, ' ').trim()
    : '';
}

export function videoTitle(item, alt = '') {
  const caption = clean(item.title) || clean(alt)
    .replace(/^.+? 使用 .+? (?:创作的|創作的)\s*/u, '')
    .replace(/^.+? (?:created )?with .+?[’']s (?:music|sound) /iu, '')
    .replace(/\s+created by .+? with .+$/iu, '');
  const title = caption.replace(/(?:^|\s)(?:[#＃][^\s#＃]+\s*)+$/u, '').trim();
  const fallback = (caption.match(/[#＃]([^\s#＃]+)/u)?.[1]) || new URL(item.url).pathname.split('/')[1] + ' 的视频';
  const chars = Array.from(title || fallback);
  return chars.length > 80 ? chars.slice(0, 79).join('') + '…' : chars.join('');
}

export function videoCard(source, items) {
  const elements = [];
  for (const { title, url, imageKey } of items) {
    const author = new URL(url).pathname.split('/')[1];
    if (elements.length) elements.push({ tag: 'hr' });
    if (imageKey) {
      elements.push({
        tag: 'img', img_key: imageKey, alt: { tag: 'plain_text', content: title },
        scale_type: 'crop_center', size: '376px 212px', preview: true, corner_radius: '6px'
      });
    }
    elements.push(
      { tag: 'div', text: { tag: 'plain_text', content: title, text_size: 'heading-3', lines: 2 } },
      { tag: 'column_set', flex_mode: 'none', columns: [
        { tag: 'column', width: 'weighted', weight: 1, vertical_align: 'center', elements: [
          { tag: 'div', text: { tag: 'plain_text', content: author + ' · ' + source, text_size: 'notation', text_color: 'grey' } }
        ] },
        { tag: 'column', width: 'auto', vertical_align: 'center', elements: [
          { tag: 'markdown', content: '[在 TikTok 打开 ↗](' + url + ')', text_size: 'notation' }
        ] }
      ] }
    );
  }
  const summary = items[0].title + (items.length > 1 ? ' 等 ' + items.length + ' 条' + source : '');
  return {
    schema: '2.0',
    config: { update_multi: true, width_mode: 'compact', summary: { content: summary } },
    ...(items.length === 1 ? { card_link: { url: items[0].url } } : {}),
    body: { direction: 'vertical', padding: '12px', vertical_spacing: '8px', elements }
  };
}
