struct Counter {
  func increment() -> Int { 1 }
  func reset() {}
}

protocol Resettable {
  func reset()
}

enum State { case ready, done }

func makeCounter() -> Counter { Counter() }
