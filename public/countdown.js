// Independent, resilient Avon Toastmasters meeting countdown.
(() => {
  const start = () => {
    const card = document.querySelector(".countdown-card");
    if (!card) return;
    const dateNode = document.querySelector("[data-next-date]");
    const noteNode = card.querySelector("[data-countdown-note]");
    const labelNode = card.querySelector(".countdown-label");
    const gridNode = card.querySelector(".countdown-grid");
    const fields = {
      days: card.querySelector("[data-days]"),
      hours: card.querySelector("[data-hours]"),
      minutes: card.querySelector("[data-minutes]"),
      seconds: card.querySelector("[data-seconds]")
    };
    if (!dateNode || !noteNode || Object.values(fields).some(node => !node)) return;
    const zone = "Pacific/Auckland";
    const formatter = new Intl.DateTimeFormat("en-NZ", {
      timeZone: zone, year: "numeric", month: "numeric", day: "numeric",
      hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23"
    });
    const localParts = date => Object.fromEntries(
      formatter.formatToParts(date)
        .filter(part => ["year","month","day","hour","minute","second"].includes(part.type))
        .map(part => [part.type, Number(part.value)])
    );
    const christchurchTime = (year, month, day, hour) => {
      const wanted = Date.UTC(year, month - 1, day, hour);
      let result = wanted;
      for (let n = 0; n < 4; n++) {
        const p = localParts(new Date(result));
        result += wanted - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
      }
      return new Date(result);
    };
    const isMeetingDay = (year, month, day) =>
      new Date(Date.UTC(year, month - 1, day)).getUTCDay() === 2 &&
      [1, 2, 4].includes(Math.floor((day - 1) / 7) + 1);
    const findNext = now => {
      const today = localParts(now);
      for (let offset = 0; offset < 15; offset++) {
        const monthDate = new Date(Date.UTC(today.year, today.month - 1 + offset, 1));
        const year = monthDate.getUTCFullYear();
        const month = monthDate.getUTCMonth() + 1;
        let tuesdays = 0;
        const count = new Date(Date.UTC(year, month, 0)).getUTCDate();
        for (let day = 1; day <= count; day++) {
          if (new Date(Date.UTC(year, month - 1, day)).getUTCDay() !== 2) continue;
          tuesdays++;
          if (![1, 2, 4].includes(tuesdays)) continue;
          const dateKey=year+'-'+String(month).padStart(2,'0')+'-'+String(day).padStart(2,'0');
          if(meetingExceptions.some(item=>item.date===dateKey))continue;
          const meeting = christchurchTime(year, month, day, 19);
          if (meeting.getTime() > now.getTime()) return meeting;
        }
      }
      throw new Error("Could not find the next meeting date.");
    };
    let target;
    let meetingExceptions=[];
    fetch('/api/meeting-schedule',{cache:'no-store'}).then(r=>r.ok?r.json():{exceptions:[]}).then(data=>{meetingExceptions=Array.isArray(data.exceptions)?data.exceptions:[];target=null;render()}).catch(()=>{});
    const render = () => {
      try {
        const now = new Date();
        const today = localParts(now);
        const meetingDay = isMeetingDay(today.year, today.month, today.day);
        // The club meeting runs from 7:00 pm to 8:30 pm Christchurch time.
        // Use real instants (not rounded minutes) so the countdown resets
        // immediately at 8:30 pm, including when the page has been left open.
        const meetingStart = christchurchTime(today.year, today.month, today.day, 19).getTime();
        const meetingEnd = christchurchTime(today.year, today.month, today.day, 20).getTime() + 30 * 60 * 1000;
        const todayKey=today.year+'-'+String(today.month).padStart(2,'0')+'-'+String(today.day).padStart(2,'0');
        const todaysException=meetingExceptions.find(item=>item.date===todayKey);
        const meetingInProgress = meetingDay && !todaysException &&
          now.getTime() >= meetingStart && now.getTime() < meetingEnd;
        const noMeetingTonight = meetingDay && todaysException &&
          now.getTime() >= meetingStart && now.getTime() < meetingEnd;

        // Once the meeting has finished, discard any previous target and
        // calculate the next 1st, 2nd or 4th Tuesday meeting afresh.
        if (meetingDay && now.getTime() >= meetingEnd) target = null;
        if (!target || target.getTime() <= now.getTime()) target = findNext(now);
        if(noMeetingTonight){
          if(labelNode)labelNode.textContent='MEETING SCHEDULE UPDATE';
          if(gridNode)gridNode.hidden=true;
          dateNode.textContent='No meeting tonight';
          noteNode.textContent=todaysException.message;
          card.setAttribute('aria-label','No Avon Toastmasters meeting tonight');
          return;
        }
        if (meetingInProgress) {
          if (labelNode) labelNode.textContent = "AVON TOASTMASTERS IS UNDER WAY";
          if (gridNode) gridNode.hidden = true;
          dateNode.textContent = "Meeting in progress";
          noteNode.textContent = "We're meeting now — you're welcome to join us!";
          card.setAttribute("aria-label", "Avon Toastmasters meeting in progress");
          return;
        }
        if (labelNode) labelNode.textContent = "COUNTING DOWN TO THE NEXT MEETING";
        if (gridNode) gridNode.hidden = false;
        card.setAttribute("aria-label", "Countdown to the next Avon Toastmasters meeting");
        const dateParts = Object.fromEntries(new Intl.DateTimeFormat("en-NZ", {
          timeZone: zone, weekday: "long", day: "numeric", month: "long", year: "numeric"
        }).formatToParts(target).map(part => [part.type, part.value]));
        const day = Number(dateParts.day);
        const suffix = day % 100 >= 11 && day % 100 <= 13
          ? "th"
          : ({ 1: "st", 2: "nd", 3: "rd" }[day % 10] || "th");
        dateNode.textContent = `${dateParts.weekday}, ${day}${suffix} ${dateParts.month} ${dateParts.year}`;
        let seconds = Math.max(0, Math.floor((target.getTime() - now.getTime()) / 1000));
        const values = {
          days: Math.floor(seconds / 86400),
          hours: Math.floor((seconds % 86400) / 3600),
          minutes: Math.floor((seconds % 3600) / 60),
          seconds: seconds % 60
        };
        Object.entries(values).forEach(([key, value]) => {
          fields[key].textContent = String(value).padStart(2, "0");
        });
        noteNode.textContent = "NZ local time";
      } catch (error) {
        console.error("Avon meeting countdown:", error);
        dateNode.textContent = "Next meeting details";
        noteNode.textContent = "Meetings are held on the 1st, 2nd and 4th Tuesday of each month at 7:00 pm.";
      }
    };
    const googleCalendar = card.querySelector("[data-google-calendar]");
    const downloadCalendar = card.querySelector("[data-download-calendar]");
    const toCalendarDate = date => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const eventDetails = () => {
      const start = new Date(target.getTime());
      const end = new Date(start.getTime() + 90 * 60 * 1000);
      const title = "Avon Toastmasters — Club Meeting";
      const location = "St Albans Community Centre, 1049 Colombo Street, Christchurch, New Zealand";
      const description = "You're invited to Avon Toastmasters!\n\nCome along to see how Toastmasters helps people build confidence in public speaking, communication and leadership in a friendly, supportive club. Guests are welcome, visits are free, and there is absolutely no obligation to speak.\n\nTIME: 7:00–8:30 pm (New Zealand local time). Please arrive 10–15 minutes early so we can welcome you.\n\nVENUE: St Albans Community Centre, 1049 Colombo Street, Christchurch, New Zealand.\n\nCAR PARKING: 126 Caledonian Road, Christchurch.\n\nFind out more: https://toastmasters.net.nz/\nQuestions? hello@toastmasters.net.nz | 027 608 4338";
      return { start, end, title, location, description };
    };
    if (googleCalendar) {
      googleCalendar.addEventListener("click", event => {
        if (!target) return event.preventDefault();
        const details = eventDetails();
        const params = new URLSearchParams({
          action: "TEMPLATE",
          text: details.title,
          dates: toCalendarDate(details.start) + "/" + toCalendarDate(details.end),
          details: details.description,
          location: details.location,
          ctz: zone
        });
        googleCalendar.href = "https://calendar.google.com/calendar/render?" + params.toString();
      });
    }
    if (downloadCalendar) {
      downloadCalendar.addEventListener("click", event => {
        event.preventDefault();
        if (!target) return;
        const details = eventDetails();
        const escapeICS = value => value.replace(/\\/g, "\\\\").replace(/,/g, "\\,").replace(/;/g, "\\;").replace(/\r?\n/g, "\\n");
        const ics = [
          "BEGIN:VCALENDAR",
          "VERSION:2.0",
          "PRODID:-//Avon Toastmasters//Meeting Calendar//EN",
          "CALSCALE:GREGORIAN",
          "METHOD:PUBLISH",
          "X-WR-TIMEZONE:Pacific/Auckland",
          "BEGIN:VEVENT",
          "UID:avon-toastmasters-" + target.getTime() + "@zl3tom.com",
          "DTSTAMP:" + toCalendarDate(new Date()),
          "DTSTART:" + toCalendarDate(details.start),
          "DTEND:" + toCalendarDate(details.end),
          "SUMMARY:" + escapeICS(details.title),
          "DESCRIPTION:" + escapeICS(details.description),
          "LOCATION:" + escapeICS(details.location),
          "URL:https://toastmasters.net.nz/",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "DESCRIPTION:" + escapeICS("Avon Toastmasters meeting in 2 days"),
          "TRIGGER:-P2D",
          "END:VALARM",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "DESCRIPTION:" + escapeICS("Avon Toastmasters meeting tomorrow"),
          "TRIGGER:-P1D",
          "END:VALARM",
          "BEGIN:VALARM",
          "ACTION:DISPLAY",
          "DESCRIPTION:" + escapeICS("Avon Toastmasters meeting starts in 4 hours"),
          "TRIGGER:-PT4H",
          "END:VALARM",
          "END:VEVENT",
          "END:VCALENDAR"
        ].join("\r\n");
        const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = "avon-toastmasters-meeting.ics";
        document.body.appendChild(link);
        link.click();
        link.remove();
        URL.revokeObjectURL(url);
      });
    }
    render();
    window.setInterval(render, 1000);
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  } else {
    start();
  }
})();