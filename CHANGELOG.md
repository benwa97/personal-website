# Reservoir Gauge change log

Notable changes to [benwa.dev/reservoir](https://benwa.dev/reservoir/), newest
first. Covers the page (this repo) and the data collector
(`wvic-data-collector`). Dates are when the work was committed.

## 2026-12-31

### Added
- Dark theme, on this page and the large view. It follows the device unless a
  visitor picks Light or Dark from the menu at the bottom of this page.
- Big-number display of Rice at `/reservoir/display/`, for a tablet left running
  on a shelf. "Large view" and "Full details" links go between the two pages.
  Add `?interact=false` to its address to ignore taps.
- Link preview card for when the page is shared by text or on social media.
- Logo in the phone header.

### Changed
- New logo: a staff gauge standing in water. The browser tab and home screen
  icons match.
- The page description no longer credits only WVIC.

## 2026-12-30

### Fixed
- Data collection works again after WVIC rebuilt their website. The collector
  now reads WVIC's new data feed instead of their old report pages.
- Inflow is now estimated from each lake's own storage and outflow. It
  previously treated Willow's release as all of Rice's inflow.
- All times show in Central, whatever time zone the visitor is in.
- The footer's WVIC link, which had stopped working.

### Added
- Three answers at the top: the level now, the 7-day trend, and where the level
  is heading over 3 days, with a margin of error and a chart of all three.
- Winter conditions (November–April): freezing trend and recent snow.
- Summer conditions (May–October): estimated water temperature and wind.
- River Flow Goal: the Wisconsin River's flow at Merrill against WVIC's target.
- Daily dam records, weather, forecast and snow in the collector.

### Changed
- New phone layout: the main answers and chart fit on the first screen, with
  the details in rows that open with a tap.
- Flow Balance is now a weekly Inflow & Outflow summary, since inflow is an
  estimate and not a live reading.
- The phone status bar matches the header.
- The footer credits WVIC for lake data, and Open-Meteo and the National Weather
  Service for weather.
- Recent Snow names its source and links to the station.

### Removed
- The 24-hour trend card and the 24-hour, 3-day and 7-day forecast table, which
  could contradict each other.

## 2026-08-11

### Added
- Reservoir icon.

## 2026-07-25

### Added
- Flow trend.
- Alert when the level is dropping at a rate of 1 foot per week.
- Disclaimer and copyright.

### Changed
- Reworked the water level chart and level trend.

## 2026-07-24

### Added
- First version of the reservoir dashboard, with a flow balance panel for Rice.
