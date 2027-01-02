Pod::Spec.new do |s|
  s.name           = 'ChatListView'
  s.version        = '0.1.0'
  s.summary        = 'Lightweight native scroll anchor, KeyboardDock registration, and scrollsToTop coordinator for chat lists.'
  s.description    = 'Wraps React Native ScrollView to provide native-frame anchor compensation, explicit KeyboardDock scroll view registration, and iOS status-bar scrollsToTop coordination.'
  s.license        = 'MIT'
  s.author         = 'happy-next'
  s.homepage       = 'https://github.com/kuaifan/happy-next'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  s.source_files = '**/*.{h,m,swift}'
end
