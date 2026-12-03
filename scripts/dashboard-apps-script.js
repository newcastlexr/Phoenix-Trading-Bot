// Phoenix bot -> Google Drive, for the trade dashboard.
//
// 1. Go to script.google.com, click "New project", delete what's there and paste all of this.
// 2. Change KEY below to some random letters and numbers (the same words go in Render as DASHBOARD_KEY).
// 3. Click Deploy -> New deployment -> the gear -> "Web app".
//    Execute as: Me.   Who has access: Anyone.   Click Deploy and allow access to your Drive.
// 4. Copy the "Web app URL" into Render as DASHBOARD_URL.
//
// The bot then sends its trade journal here every 5 minutes and right after each trade, and this
// saves it in your Drive as phoenix-bot-journal.json, which the dashboard reads. Only a request
// carrying KEY can write the file; nothing else in your Drive is touched.

const KEY = 'change-me';
const NAME = 'phoenix-bot-journal.json';

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return reply('bad request');
  }
  if (!body || KEY === 'change-me' || body.key !== KEY) return reply('wrong key');
  const text = JSON.stringify(body.journal);
  const files = DriveApp.getFilesByName(NAME);
  while (files.hasNext()) {
    const f = files.next();
    if (!f.isTrashed()) {
      f.setContent(text);
      return reply('ok');
    }
  }
  DriveApp.createFile(NAME, text, MimeType.PLAIN_TEXT);
  return reply('ok');
}

function reply(s) {
  return ContentService.createTextOutput(s);
}
