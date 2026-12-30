import * as React from 'react';
import TabView from 'react-native-bottom-tabs';

// Memoized so parent MainView re-renders (triggered by session list updates) do not re-run
// react-native-bottom-tabs' internal `items = routes.map(...)` and repeatedly invoke native
// `RCTTabViewManager.setItems` -> `BottomNavigationView.updateItems` + drawable reloads on Android.
export default React.memo(TabView) as typeof TabView;
